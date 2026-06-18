import {
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
} from 'class-validator';

export class CreateTimeOffDto {
  @IsString()
  @IsNotEmpty()
  employeeId: string;

  @IsString()
  @IsNotEmpty()
  locationId: string;

  @IsNumber()
  @IsPositive()
  days: number;

  @IsISO8601()
  startDate: string;

  @IsISO8601()
  endDate: string;

  /** Optional client key to make creation idempotent across retries. */
  @IsOptional()
  @IsString()
  idempotencyKey?: string;
}
