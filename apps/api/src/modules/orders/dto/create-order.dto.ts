import { ArrayMinSize, IsArray, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Max, Matches, Min, ValidateBy, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

// El precio no se acepta del cliente en producción: se toma del tipo de entrada del evento (o unitPrice en tests).
export class CreateOrderItemDto {
  // UUID o legacyId (e1, e2...).
  @IsString()
  @IsNotEmpty()
  eventId: string;

  // Id o nombre del tipo de entrada (por ejemplo "tt1a" o "General").
  @IsString()
  @IsNotEmpty()
  ticketType: string;

  @IsInt()
  @Min(1)
  @Max(20)
  quantity: number;

  @IsOptional()
  @IsNumber()
  unitPrice?: number;
}

export class CreateOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items: CreateOrderItemDto[];
}

/** Algoritmo de Luhn: descarta números de tarjeta mal tipeados antes de llamar al proveedor. */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Vencimiento MM/AA: mes 01-12, no vencido (vale hasta el último día del mes) y como mucho 20 años adelante. */
export function isValidCardExpiry(value: string, now = new Date()): boolean {
  const match = /^(\d{2})\/(\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[1]);
  const year = 2000 + Number(match[2]);
  if (month < 1 || month > 12) return false;
  const current = now.getFullYear() * 12 + now.getMonth();
  const expiry = year * 12 + (month - 1);
  return expiry >= current && expiry <= current + 20 * 12;
}

export class PayOrderDto {
  // 13 a 19 dígitos (se admiten espacios entre grupos) y dígito verificador de Luhn correcto.
  @Matches(/^\d(?: ?\d){12,18}$/, { message: 'card must contain 13 to 19 digits' })
  @ValidateBy({
    name: 'luhn',
    validator: {
      validate: (value: unknown) => typeof value === 'string' && passesLuhn(value.replace(/ /g, '')),
      defaultMessage: () => 'card number is not valid (Luhn check failed)',
    },
  })
  card: string;

  // Opcional para no romper clientes existentes; si se envía, tiene que ser una fecha MM/AA vigente.
  @IsOptional()
  @ValidateBy({
    name: 'cardExpiry',
    validator: {
      validate: (value: unknown) => typeof value === 'string' && isValidCardExpiry(value),
      defaultMessage: () => 'expiry must be a valid, non-expired MM/YY date',
    },
  })
  expiry?: string;
}

export class CreateMpPreferenceDto {
  @IsOptional()
  @IsString()
  backUrl?: string;
}

export class ConfirmMpPaymentDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{1,20}$/, { message: 'paymentId debe ser el número de pago de Mercado Pago' })
  paymentId: string;
}
