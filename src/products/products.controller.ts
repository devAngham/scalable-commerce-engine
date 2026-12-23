import { 
	Body,
	Controller,
	Post,
	Get,
	Delete,
	Patch,
	Param,
	Request,
	UseGuards
} from "@nestjs/common";

import { CreateProductDto } from "./dto/create-product.dto";
import { ProductsService } from "./products.service";
import { RolesGuard } from "../common/guards/roles.guard";
import { JwtAuthGuard } from "../common/guards/jwt-auth.guard";
import { Roles, Role } from "../common/decorators/roles.decorator";
import { UpdateProductDto } from "./dto/update-product.dto";
import { AuthenticatedRequest } from "../common/types/authenticated-request.type";

@Controller('products')
export class ProductsController {

	constructor(
	private productsService: ProductsService
	) {}

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.SELLER)
@Post()
create(@Request() req: AuthenticatedRequest, @Body() createProductDto: CreateProductDto) {
	return this.productsService.createProduct(createProductDto, req.user.id);
}

@Get()
findAll() {
	return this.productsService.findAll();
}

@Get(':id')
findOne(@Param('id') id: string) {
	return this.productsService.findOne(id);
}

@Patch(':id')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.SELLER)
update(
	@Request() req: AuthenticatedRequest,
	@Param('id') id: string,
	@Body() updateProductDto: UpdateProductDto,
) {
	return this.productsService.updateProduct(id, updateProductDto, req.user);
}

@Delete(':id')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
remove(@Param('id') id: string) {
	return this.productsService.remove(id);
}
}
