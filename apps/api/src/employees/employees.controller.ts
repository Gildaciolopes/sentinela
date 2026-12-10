import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  CreateEmployeeSchema,
  EmployeeListSchema,
  EmployeeSchema,
  UpdateEmployeeSchema,
  type Employee,
} from '@sentinela/schemas';
import { type Actor, CurrentActor, RequirePermission } from '../auth/actor.js';
import { parse } from '../common/parse.js';
import { EmployeesService } from './employees.service.js';

@Controller('employees')
export class EmployeesController {
  constructor(@Inject(EmployeesService) private readonly employees: EmployeesService) {}

  @Get()
  @RequirePermission('employee:read')
  async list(@CurrentActor() actor: Actor): Promise<{ employees: Employee[] }> {
    return EmployeeListSchema.parse({ employees: await this.employees.list(actor) });
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('employee:manage')
  async create(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<Employee> {
    return EmployeeSchema.parse(
      await this.employees.create(actor, parse(CreateEmployeeSchema, body)),
    );
  }

  @Patch(':id')
  @RequirePermission('employee:manage')
  async update(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<Employee> {
    return EmployeeSchema.parse(
      await this.employees.update(actor, id, parse(UpdateEmployeeSchema, body)),
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('employee:manage')
  async remove(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<void> {
    await this.employees.remove(actor, id);
  }
}
