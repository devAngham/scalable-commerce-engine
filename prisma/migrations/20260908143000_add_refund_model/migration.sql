-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'REQUIRES_ACTION', 'SUCCEEDED', 'FAILED', 'CANCELED');

-- CreateEnum
CREATE TYPE "RefundReason" AS ENUM ('DUPLICATE', 'FRAUDULENT', 'REQUESTED_BY_CUSTOMER', 'EXPIRED_UNCAPTURED_CHARGE');

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "refundedCents" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "stripeRefundId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "reason" "RefundReason",
    "initiatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Refund_stripeRefundId_key" ON "Refund"("stripeRefundId");

-- CreateIndex
CREATE INDEX "Refund_paymentId_idx" ON "Refund"("paymentId");

-- CreateIndex
CREATE INDEX "Refund_orderId_idx" ON "Refund"("orderId");

-- CreateIndex
CREATE INDEX "Refund_initiatedByUserId_idx" ON "Refund"("initiatedByUserId");

-- CreateIndex
CREATE INDEX "Refund_status_createdAt_idx" ON "Refund"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_initiatedByUserId_fkey" FOREIGN KEY ("initiatedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────
-- CHECK constraints: not expressible in schema.prisma (no @check
-- attribute in Prisma 5.x). Same hand-written pattern as Payment.
-- ─────────────────────────────────────────────────────────────

-- A refund is always a positive amount in minor units. Reversing a refund is
-- a status change to FAILED/CANCELED, never a negative row — mirroring the
-- rule that Payment.amountCents is never negative.
ALTER TABLE "Refund"
  ADD CONSTRAINT "Refund_amountCents_positive" CHECK ("amountCents" > 0);

-- VARCHAR(3) bounds the length; this bounds the character set to Stripe's
-- uppercase ISO 4217 codes. Equality with the parent Payment's currency is a
-- cross-row condition and is enforced by trigger instead, below.
ALTER TABLE "Refund"
  ADD CONSTRAINT "Refund_currency_format" CHECK ("currency" ~ '^[A-Z]{3}$');

-- ─────────────────────────────────────────────────────────────
-- The over-refund invariant.
--
-- "SUM(Refund.amountCents) <= Payment.amountCents" is an aggregate over
-- sibling rows. A CHECK constraint sees one row and cannot contain a
-- subquery, so it cannot be written as a CHECK on "Refund" directly.
--
-- It becomes enforceable by materialising the sum onto the parent as
-- Payment.refundedCents: the aggregate turns into a per-row CHECK, and the
-- UPDATE that maintains it takes a row lock that serialises concurrent
-- refunds. The trigger below is the only writer of that column.
--
-- This CHECK is the backstop, not the primary error path: the trigger raises
-- a readable message first. This one also catches a hand-written UPDATE that
-- edits refundedCents directly.
-- ─────────────────────────────────────────────────────────────
ALTER TABLE "Payment"
  ADD CONSTRAINT "Payment_refundedCents_within_amount"
  CHECK ("refundedCents" >= 0 AND "refundedCents" <= "amountCents");

-- Which refund states reserve funds against the payment. PENDING and
-- REQUIRES_ACTION count: money in flight is money that cannot be refunded a
-- second time. FAILED and CANCELED release the reservation.
--
-- Kept as a named function rather than inlined so the predicate has exactly
-- one definition. It is mirrored in the RefundStatus doc comment in
-- schema.prisma — change one and you must change the other.
CREATE OR REPLACE FUNCTION refund_counts_against_payment("s" "RefundStatus")
RETURNS BOOLEAN AS $$
  SELECT "s" IN ('PENDING', 'REQUIRES_ACTION', 'SUCCEEDED');
$$ LANGUAGE sql IMMUTABLE;

-- ─────────────────────────────────────────────────────────────
-- Identity-fact immutability, same pattern as WebhookEvent.
--
-- Load-bearing for the counter trigger below, not just hygiene: that trigger
-- computes a delta assuming paymentId and amountCents never change after
-- INSERT. Unlock these columns and its arithmetic silently desyncs
-- Payment.refundedCents from the real sum.
--
-- NOTE: Prisma does not track triggers. Renaming any of these columns in a
-- later migration will not update this function — edit it by hand.
-- ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION refund_identity_facts_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."paymentId"            IS DISTINCT FROM OLD."paymentId"
     OR NEW."orderId"           IS DISTINCT FROM OLD."orderId"
     OR NEW."stripeRefundId"    IS DISTINCT FROM OLD."stripeRefundId"
     OR NEW."amountCents"       IS DISTINCT FROM OLD."amountCents"
     OR NEW."currency"          IS DISTINCT FROM OLD."currency"
     OR NEW."initiatedByUserId" IS DISTINCT FROM OLD."initiatedByUserId"
     OR NEW."createdAt"         IS DISTINCT FROM OLD."createdAt"
  THEN
    RAISE EXCEPTION 'Refund identity columns are immutable (id=%)', OLD."id";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Scoped with UPDATE OF so a status write does not pay the dispatch cost.
CREATE TRIGGER refund_identity_facts_immutable
BEFORE UPDATE OF "paymentId", "orderId", "stripeRefundId", "amountCents", "currency", "initiatedByUserId", "createdAt"
ON "Refund"
FOR EACH ROW
EXECUTE FUNCTION refund_identity_facts_immutable();

-- ─────────────────────────────────────────────────────────────
-- Maintains Payment.refundedCents, and enforces the cross-row conditions
-- that the denormalised orderId/currency columns and the refund-eligibility
-- rule depend on.
--
-- Ordering inside matters: the parent row is locked BEFORE its totals are
-- read. Reading first and locking later is the read-then-write race that
-- SCE-002 was — at READ COMMITTED two concurrent inserts would each see the
-- other's uncommitted row as absent, and both would pass.
-- ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION refund_sync_payment_refunded_cents()
RETURNS TRIGGER AS $$
DECLARE
  v_payment_id     TEXT;
  v_amount         INTEGER;
  v_currency       VARCHAR(3);
  v_order_id       TEXT;
  v_refunded       INTEGER;
  v_payment_status "PaymentStatus";
  v_delta          INTEGER := 0;
BEGIN
  -- NEW is unassigned on DELETE; referencing it there is an error.
  IF TG_OP = 'DELETE' THEN
    v_payment_id := OLD."paymentId";
  ELSE
    v_payment_id := NEW."paymentId";
  END IF;

  SELECT "amountCents", "currency", "orderId", "refundedCents", "status"
    INTO v_amount, v_currency, v_order_id, v_refunded, v_payment_status
    FROM "Payment"
    WHERE "id" = v_payment_id
    FOR UPDATE;

  IF TG_OP <> 'DELETE' THEN
    -- Refund.orderId is denormalised for cheap per-order history. That is
    -- only safe because of this check: without it the two links could
    -- disagree, and an order's refund history would silently omit or invent
    -- rows.
    IF NEW."orderId" IS DISTINCT FROM v_order_id THEN
      RAISE EXCEPTION
        'Refund.orderId (%) does not match the orderId (%) of Payment %',
        NEW."orderId", v_order_id, v_payment_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    -- Without this, refundedCents would be a sum of unlike units.
    IF NEW."currency" IS DISTINCT FROM v_currency THEN
      RAISE EXCEPTION
        'Refund.currency (%) does not match the currency (%) of Payment %',
        NEW."currency", v_currency, v_payment_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF refund_counts_against_payment(NEW."status") THEN
      v_delta := v_delta + NEW."amountCents";
    END IF;
  END IF;

  -- A payment can only be refunded once Stripe has actually captured the
  -- money — checked only at creation, not on later status transitions of an
  -- already-valid Refund row. Payment.status is mutable (e.g. a later
  -- dispute), and re-checking it on every Refund status update would let a
  -- Payment's status changing after the fact retroactively invalidate a
  -- refund that was legitimate when it was created.
  IF TG_OP = 'INSERT' AND v_payment_status <> 'SUCCEEDED' THEN
    RAISE EXCEPTION
      'Refund cannot be created against payment % because its status is % (must be SUCCEEDED)',
      v_payment_id, v_payment_status
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP <> 'INSERT' AND refund_counts_against_payment(OLD."status") THEN
    v_delta := v_delta - OLD."amountCents";
  END IF;

  IF v_delta = 0 THEN
    RETURN NULL;
  END IF;

  IF v_refunded + v_delta > v_amount THEN
    RAISE EXCEPTION
      'Refund would bring total refunded on payment % to % minor units, exceeding the payment amount of %',
      v_payment_id, v_refunded + v_delta, v_amount
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE "Payment"
    SET "refundedCents" = "refundedCents" + v_delta
    WHERE "id" = v_payment_id;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER refund_sync_payment_refunded_cents
AFTER INSERT OR DELETE OR UPDATE OF "status" ON "Refund"
FOR EACH ROW
EXECUTE FUNCTION refund_sync_payment_refunded_cents();
