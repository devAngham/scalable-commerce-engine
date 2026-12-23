import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';

import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedRequest } from '../common/types/authenticated-request.type';
import { CreateReviewDto } from './dto/create-review.dto';
import { ReviewsService } from './reviews.service';

@Controller()
export class ReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Post('products/:id/reviews')
  @UseGuards(JwtAuthGuard)
  saveReview(
    @Request() req: AuthenticatedRequest,
    @Param('id') productId: string,
    @Body() dto: CreateReviewDto,
  ) {
    return this.reviewsService.saveReview(req.user.id, productId, dto);
  }

  @Get('products/:id/reviews')
  getProductReviews(
    @Param('id') productId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
  ) {
    return this.reviewsService.getProductReviews(productId, page);
  }

  @Delete('reviews/:id')
  @UseGuards(JwtAuthGuard)
  deleteReview(@Request() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.reviewsService.deleteReview(id, req.user);
  }
}
