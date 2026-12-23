import {
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Post,
  Query,
  Request,
  UseGuards,
  Patch,
  Param,
  Body,
} from "@nestjs/common";
import { JwtAuthGuard } from "../common/guards/jwt-auth.guard";
import { RolesGuard } from "../common/guards/roles.guard";
import { OrdersService } from "./orders.service";
import { Roles } from "../common/decorators/roles.decorator";
import { Role } from "../common/decorators/roles.decorator";
import { UpdateOrderStatusDto } from "./dto/update-order-status.dto";
import { AuthenticatedRequest } from "../common/types/authenticated-request.type";

@Controller('orders')
export class OrdersController {
  
  constructor( private readonly ordersService: OrdersService) {}

  @Post('checkout')
  @UseGuards(JwtAuthGuard)
  checkout(@Request() req: AuthenticatedRequest) {
    return this.ordersService.checkout(req.user.id);
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  getMyOrders(
    @Request() req: AuthenticatedRequest,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
  ) {
    return this.ordersService.getMyOrders(req.user.id, page);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  getMyOrder(@Request() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.ordersService.getMyOrder(req.user.id, id);
  }

  @Patch(':id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(Role.ADMIN)
  updateOrderStatus(
    @Param('id') id: string,
    @Body() body: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateOrderStatus(id, body.status);
  }
}
