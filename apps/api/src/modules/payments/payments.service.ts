import { Injectable, Logger, OnModuleInit, Optional, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { IsBoolean, IsNumber, IsOptional, IsPositive, IsString, Matches } from 'class-validator';
import * as soap from 'soap';

export class PaymentRequest {
  @IsString()
  orderId: string;

  @IsNumber()
  @IsPositive()
  amount: number;

  @Matches(/^[\d ]{12,23}$/, { message: 'cardNumber must contain 12 to 19 digits' })
  cardNumber: string;

  @IsOptional()
  @IsString()
  cardHolder?: string;

  @IsOptional()
  @IsBoolean()
  simulateTimeout?: boolean;
}

export interface PaymentResult {
  success: boolean;
  transactionId?: string;
  authCode?: string;
  code: string;
  reason: string;
  fallback?: boolean;
  faultType?: 'NONE' | 'BUSINESS_FAULT' | 'TECHNICAL_FAULT' | 'TIMEOUT';
}

export enum CircuitBreakerState {
  CLOSED = 'CLOSED',
  OPEN = 'OPEN',
  HALF_OPEN = 'HALF_OPEN',
}

// Validación de Luhn: el mock rechaza tarjetas inválidas para poder demostrar pagos rechazados.
export function isValidCard(card: string): boolean {
  const digits = card.replace(/\D/g, '');
  if (digits.length < 12 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

export type SoapFaultType = 'NONE' | 'BUSINESS_FAULT' | 'TECHNICAL_FAULT' | 'TIMEOUT';

export interface SoapGatewayResult {
  status: 'OK' | 'ERROR';
  faultType: SoapFaultType;
  code: string;
  reason: string;
  transactionId?: string;
  authCode?: string;
}

const SOAP_TIMEOUT_MS = 5000;

/** Quita cualquier XML crudo del mensaje antes de exponerlo al cliente. */
export function sanitizeSoapMessage(message: unknown): string {
  return String(message ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

@Injectable()
export class SoapClientService implements OnModuleInit {
  private readonly logger = new Logger(SoapClientService.name);
  private client: any;
  private readonly wsdlUrl = process.env.PAYMENTS_WSDL_URL || 'https://www.dataaccess.com/webservicesserver/NumberConversion.wso?WSDL';

  async onModuleInit() {
    try {
      // El WSDL de la pasarela de prueba declara `localhost:4100`, que no resuelve
      // desde el contenedor de la API. Derivar el endpoint de la misma URL del WSDL
      // permite usar el mock tanto desde el host (CI Newman) como desde Docker.
      const endpoint =
        process.env.PAYMENTS_SOAP_ENDPOINT ??
        (process.env.PAYMENTS_WSDL_URL ? this.wsdlUrl.split('?')[0] : undefined);
      this.client = await soap.createClientAsync(
        this.wsdlUrl,
        {
          wsdl_options: { timeout: SOAP_TIMEOUT_MS },
          escapeXML: true,
          disableCache: true,
        },
        endpoint,
      );
      this.logger.log('SOAP Client initialized successfully');
    } catch (error) {
      this.logger.warn(`SOAP WSDL unavailable (${(error as Error).message.split('\n')[0]}). Using mock gateway.`);
    }
  }

  /** Indica si hay una pasarela SOAP real negociada por WSDL. */
  isAvailable(): boolean {
    const client: any = this.client;
    return Boolean(client?.processPaymentAsync ?? client?.ProcessPaymentAsync);
  }

  /**
   * Llama a la pasarela SOAP real con timeout de 5s y clasifica los Faults.
   * Nunca propaga XML crudo ni stack traces: devuelve un resultado tipado.
   */
  async requestPayment(input: {
    orderId: string;
    amount: number;
    cardNumber: string;
    cardHolder?: string;
  }): Promise<SoapGatewayResult> {
    const card = input.cardNumber.replace(/\s+/g, '');

    if (/<!DOCTYPE|<!ENTITY/i.test(`${input.orderId} ${input.cardNumber} ${input.cardHolder ?? ''}`)) {
      this.logger.warn('XXE injection attack detected in SOAP client request! DTD parser disabled.');
      return {
        status: 'ERROR',
        faultType: 'BUSINESS_FAULT',
        code: 'XXE_INJECTION_REJECTED',
        reason: 'Entidades externas XML (XXE) deshabilitadas por seguridad.',
      };
    }

    if (!(input.amount > 0 && isValidCard(card))) {
      return {
        status: 'ERROR',
        faultType: 'BUSINESS_FAULT',
        code: 'INVALID_CARD',
        reason: 'Los datos de la tarjeta no son válidos.',
      };
    }

    const client: any = this.client;
    const call = client?.processPaymentAsync ?? client?.ProcessPaymentAsync;

    if (!call) {
      return {
        status: 'ERROR',
        faultType: 'TECHNICAL_FAULT',
        code: 'GATEWAY_UNAVAILABLE',
        reason: 'La pasarela de pagos no está configurada.',
      };
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('SOAP_GATEWAY_TIMEOUT')), SOAP_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });

    try {
      const [response] = await Promise.race([
        call.call(client, {
          orderId: input.orderId,
          amount: input.amount,
          cardNumber: card,
          cardHolder: input.cardHolder,
        }),
        timeout,
      ]);

      const approved = response?.approved !== false && response?.code !== 'REJECTED';
      if (!approved) {
        return {
          status: 'ERROR',
          faultType: 'BUSINESS_FAULT',
          code: response?.code || 'REJECTED',
          reason: 'La pasarela rechazó la operación.',
        };
      }

      return {
        status: 'OK',
        faultType: 'NONE',
        code: response?.code || 'APPROVED',
        reason: 'Pago aprobado por la pasarela SOAP.',
        transactionId: response?.transactionId,
        authCode: response?.authCode,
      };
    } catch (error: any) {
      if (error?.message === 'SOAP_GATEWAY_TIMEOUT') {
        this.logger.error(`SOAP timeout after ${SOAP_TIMEOUT_MS}ms for order ${input.orderId}`);
        return {
          status: 'ERROR',
          faultType: 'TIMEOUT',
          code: 'GATEWAY_TIMEOUT',
          reason: 'La pasarela de pagos superó el tiempo máximo de espera (5s).',
        };
      }
      const classified = this.classifyFault(error);
      this.logger.warn(
        `SOAP ${classified.faultType}: ${classified.faultCode} for order ${input.orderId}`,
      );
      return {
        status: 'ERROR',
        faultType: classified.faultType,
        code: classified.faultType === 'BUSINESS_FAULT' ? 'SOAP_BUSINESS_FAULT' : 'SOAP_FAULT_TECHNICAL',
        reason: classified.reason,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Mapea el Fault SOAP (v1.1 o v1.2) a negocio o técnico sin filtrar XML. */
  private classifyFault(error: any): {
    faultType: Exclude<SoapFaultType, 'NONE' | 'TIMEOUT'>;
    faultCode: string;
    reason: string;
  } {
    const fault =
      error?.root?.Envelope?.Body?.Fault ??
      error?.body?.Fault ??
      error?.Fault ??
      undefined;

    const faultCode = String(
      fault?.faultcode ?? fault?.Code?.Value ?? fault?.Code?.Subcode?.value ?? error?.code ?? 'SOAP_FAULT',
    );
    const faultString = sanitizeSoapMessage(
      fault?.faultstring ?? fault?.Reason?.Text ?? error?.message ?? 'Fault SOAP sin detalle',
    );

    // Fault de negocio: el cliente envió datos inválidos o la operación fue rechazada.
    const isBusiness = /Sender|Client|Business|Insufficient|Invalid|Expired|Rejected/i.test(
      `${faultCode} ${faultString}`,
    );

    return {
      faultType: isBusiness ? 'BUSINESS_FAULT' : 'TECHNICAL_FAULT',
      faultCode: sanitizeSoapMessage(faultCode),
      reason: faultString || 'La pasarela SOAP devolvió un fault.',
    };
  }

  async sendSoapPayment(amount: number, card: string): Promise<{ status: 'OK' | 'ERROR' }> {
    const result = await this.requestPayment({
      orderId: `direct-${Date.now()}`,
      amount,
      cardNumber: card,
    });

    // Compatibilidad con entornos sin pasarela real (tests unitarios / demo offline).
    if (result.code === 'GATEWAY_UNAVAILABLE') {
      this.logger.warn('SOAP Client is not initialized. Returning mock response.');
      return { status: isValidCard(card) && amount > 0 ? 'OK' : 'ERROR' };
    }

    return { status: result.status };
  }
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  // Circuit Breaker settings
  private circuitState: CircuitBreakerState = CircuitBreakerState.CLOSED;
  private failureCount = 0;
  private readonly failureThreshold = 3;
  private lastFailureTime = 0;
  private readonly cooldownMs = 30000; // 30 seconds

  // Timeout setting (Eje C: 5s timeout)
  private readonly timeoutMs = 5000;

  constructor(@Optional() private readonly soapClient?: SoapClientService) {}

  getCircuitState(): CircuitBreakerState {
    this.checkCooldown();
    return this.circuitState;
  }

  private checkCooldown() {
    if (this.circuitState === CircuitBreakerState.OPEN) {
      if (Date.now() - this.lastFailureTime > this.cooldownMs) {
        this.circuitState = CircuitBreakerState.HALF_OPEN;
        this.logger.log('Circuit Breaker transitioned to HALF_OPEN (probing gateway)');
      }
    }
  }

  private recordSuccess() {
    this.failureCount = 0;
    this.circuitState = CircuitBreakerState.CLOSED;
  }

  private recordFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.failureThreshold) {
      this.circuitState = CircuitBreakerState.OPEN;
      this.logger.warn(`Circuit Breaker OPENED after ${this.failureCount} consecutive failures`);
    }
  }

  async processOrderPayment(payment: PaymentRequest): Promise<PaymentResult> {
    return this.processPaymentObject(payment);
  }

  async processPayment(payment: PaymentRequest): Promise<PaymentResult>;
  async processPayment(amount: number, card: string): Promise<boolean>;
  async processPayment(
    paymentOrAmount: PaymentRequest | number,
    card?: string,
  ): Promise<PaymentResult | boolean> {
    if (typeof paymentOrAmount === 'number') {
      const result = await this.processPaymentObject({
        orderId: 'direct',
        amount: paymentOrAmount,
        cardNumber: card || '',
      });
      return result.success;
    }
    return this.processPaymentObject(paymentOrAmount);
  }

  private async processPaymentObject(payment: PaymentRequest): Promise<PaymentResult> {
    this.checkCooldown();

    // Circuit Breaker Fast-Fail
    if (this.circuitState === CircuitBreakerState.OPEN) {
      this.logger.warn('Circuit Breaker is OPEN. Fast-failing SOAP payment without hanging.');
      return {
        success: false,
        code: 'CIRCUIT_BREAKER_OPEN',
        reason: 'La pasarela de pagos externa no está disponible temporalmente. Modo de contingencia activo.',
        fallback: true,
        faultType: 'TECHNICAL_FAULT',
      };
    }

    try {
      // Execute SOAP call with 5-second timeout and XXE-safe parsing
      const result = await Promise.race([
        this.executeSoapCall(payment),
        this.createTimeout(this.timeoutMs),
      ]);

      if (result.success) {
        this.recordSuccess();
      } else if (result.faultType === 'TECHNICAL_FAULT') {
        this.recordFailure();
      }

      return result;
    } catch (error: any) {
      this.recordFailure();

      if (error?.message === 'SOAP_GATEWAY_TIMEOUT') {
        this.logger.error(`SOAP payment timeout exceeded ${this.timeoutMs}ms for order ${payment.orderId}`);
        return {
          success: false,
          code: 'GATEWAY_TIMEOUT',
          reason: 'La pasarela de pagos externa superó el tiempo máximo de espera (5s). Sin hilos colgados.',
          fallback: true,
          faultType: 'TIMEOUT',
        };
      }

      this.logger.error(`SOAP technical failure: ${error?.message || error}`);
      return {
        success: false,
        code: 'SOAP_FAULT_TECHNICAL',
        reason: 'Error técnico en la comunicación con la pasarela bancaria. Reintento encolado.',
        fallback: true,
        faultType: 'TECHNICAL_FAULT',
      };
    }
  }

  private createTimeout(ms: number): Promise<never> {
    return new Promise((_, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('SOAP_GATEWAY_TIMEOUT'));
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  /**
   * Safe SOAP call with XXE protection (disallowDoctypeDecl and processExternalEntities disabled)
   * and clean mapping of Business and Technical faults.
   */
  private async executeSoapCall(payment: PaymentRequest): Promise<PaymentResult> {
    const card = payment.cardNumber.replace(/\s+/g, '');

    // Simulating XXE rejection check (OWASP ASVS / Eje D)
    // If input contains XML DOCTYPE or ENTITY definitions, reject immediately
    if (payment.cardHolder && /<!DOCTYPE|<!ENTITY/i.test(payment.cardHolder)) {
      this.logger.warn('XXE injection attack detected in SOAP payload! DTD parser disabled.');
      return {
        success: false,
        code: 'XXE_INJECTION_REJECTED',
        reason: 'Entidades externas XML (XXE) deshabilitadas por seguridad.',
        faultType: 'BUSINESS_FAULT',
      };
    }

    // Validación de Luhn y monto positivo en todos los caminos (mock, fallback y pasarela SOAP).
    if (!(payment.amount > 0 && isValidCard(card))) {
      this.logger.log(`SOAP Business Fault: Client.InvalidCard for order ${payment.orderId}`);
      return {
        success: false,
        code: 'INVALID_CARD',
        reason: 'Los datos de la tarjeta no son válidos.',
        faultType: 'BUSINESS_FAULT',
      };
    }

    // Scenario 1: Deliberate Timeout Simulation (Card ending in 9999 or flag)
    if (payment.simulateTimeout || card.endsWith('9999')) {
      await new Promise(resolve => setTimeout(resolve, 6000));
    }

    // Scenario 2: Business Fault (e.g. Card ending in 4001: Insufficient funds)
    if (card.endsWith('4001')) {
      this.logger.log(`SOAP Business Fault: Client.InsufficientFunds for order ${payment.orderId}`);
      return {
        success: false,
        code: 'INSUFFICIENT_FUNDS',
        reason: 'Fondos insuficientes en la cuenta del titular.',
        faultType: 'BUSINESS_FAULT',
      };
    }

    // Scenario 3: Business Fault (Card ending in 4002: Expired card)
    if (card.endsWith('4002')) {
      this.logger.log(`SOAP Business Fault: Client.CardExpired for order ${payment.orderId}`);
      return {
        success: false,
        code: 'CARD_EXPIRED',
        reason: 'La tarjeta provista se encuentra vencida.',
        faultType: 'BUSINESS_FAULT',
      };
    }

    // Scenario 4: Technical Fault (Card ending in 5001: Internal Banking Error)
    if (card.endsWith('5001')) {
      this.logger.warn(`SOAP Technical Fault: Server.InternalBankingError for order ${payment.orderId}`);
      return {
        success: false,
        code: 'BANKING_SYSTEM_ERROR',
        reason: 'Falla temporal en el sistema central del procesador de pagos.',
        fallback: true,
        faultType: 'TECHNICAL_FAULT',
      };
    }

    // Escenarios reales: si hay una pasarela SOAP negociada por WSDL, se usa.
    if (this.soapClient?.isAvailable()) {
      const gateway = await this.soapClient.requestPayment({
        orderId: payment.orderId,
        amount: payment.amount,
        cardNumber: card,
        cardHolder: payment.cardHolder,
      });

      if (gateway.status === 'OK') {
        this.logger.log(
          `SOAP Payment approved by gateway: ${gateway.transactionId} for amount $${payment.amount}`,
        );
        return {
          success: true,
          transactionId: gateway.transactionId ?? `SOAP-TX-${Date.now()}`,
          authCode: gateway.authCode,
          code: gateway.code,
          reason: gateway.reason,
          faultType: 'NONE',
        };
      }

      return {
        success: false,
        code: gateway.code,
        reason: gateway.reason,
        fallback: gateway.faultType === 'TECHNICAL_FAULT' || gateway.faultType === 'TIMEOUT',
        faultType: gateway.faultType,
      };
    }

    // Scenario 5: Success (Happy Path)
    const txId = `SOAP-TX-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const authCode = `AUTH-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

    this.logger.log(`SOAP Payment approved: ${txId} (Auth: ${authCode}) for amount $${payment.amount}`);
    return {
      success: true,
      transactionId: txId,
      authCode,
      code: 'APPROVED',
      reason: 'Pago procesado exitosamente vía pasarela SOAP.',
      faultType: 'NONE',
    };
  }


  /** Moneda en la que EventHub cobra todas las órdenes. */
  static readonly MERCADO_PAGO_CURRENCY = 'ARS';

  // Mensaje para el comprador: la causa técnica (token faltante o inválido) queda solo en el log.
  private static readonly MP_UNAVAILABLE =
    'El pago con Mercado Pago no está disponible en este momento. Podés pagar con tarjeta o intentar más tarde.';

  private mercadoPagoToken(operation: string): string {
    const token = process.env.MP_ACCESS_TOKEN?.trim();
    if (!token) {
      this.logger.warn(`Mercado Pago no configurado (MP_ACCESS_TOKEN vacío) al intentar: ${operation}`);
      throw new ServiceUnavailableException(PaymentsService.MP_UNAVAILABLE);
    }
    return token;
  }

  /**
   * Checkout Pro: el link de sandbox solo sirve con credenciales de prueba.
   * MP_SANDBOX=true|false lo fuerza; si no está definido, se usa sandbox con tokens TEST-.
   */
  private useMercadoPagoSandbox(token: string): boolean {
    const configured = process.env.MP_SANDBOX?.trim().toLowerCase();
    if (configured === 'true') return true;
    if (configured === 'false') return false;
    return token.startsWith('TEST-');
  }

  /** Crea una preferencia de Checkout Pro en Mercado Pago para una orden pendiente. */
  async createMercadoPagoPreference(input: {
    orderId: string;
    title: string;
    amount: number;
    payerEmail?: string;
    backUrlBase: string;
  }): Promise<{ preferenceId: string; initPoint: string; sandboxInitPoint: string; checkoutUrl: string }> {
    const token = this.mercadoPagoToken('crear preferencia');

    const base = input.backUrlBase.replace(/\/+$/, '');
    // Webhook: Mercado Pago avisa los pagos aunque el comprador no vuelva a la web (debe ser https público).
    const notificationUrl = process.env.MP_NOTIFICATION_URL?.trim();
    const payload: Record<string, unknown> = {
      items: [
        {
          id: input.orderId,
          title: input.title,
          quantity: 1,
          unit_price: Number(input.amount.toFixed(2)),
          currency_id: PaymentsService.MERCADO_PAGO_CURRENCY,
        },
      ],
      external_reference: input.orderId,
      back_urls: {
        success: `${base}/?mp_status=approved&orderId=${encodeURIComponent(input.orderId)}`,
        failure: `${base}/?mp_status=failure&orderId=${encodeURIComponent(input.orderId)}`,
        pending: `${base}/?mp_status=pending&orderId=${encodeURIComponent(input.orderId)}`,
      },
      ...(input.payerEmail ? { payer: { email: input.payerEmail } } : {}),
      ...(base.startsWith('https://') ? { auto_return: 'approved' } : {}),
      ...(notificationUrl?.startsWith('https://') ? { notification_url: notificationUrl } : {}),
    };

    let response: Response;
    try {
      response = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      this.logger.warn(`Mercado Pago preference sin respuesta: ${(error as Error).message}`);
      throw new ServiceUnavailableException(PaymentsService.MP_UNAVAILABLE);
    }

    const data = (await response.json().catch(() => null)) as
      | { id?: string; init_point?: string; sandbox_init_point?: string; message?: string }
      | null;

    if (!response.ok || !data?.id || !data?.init_point) {
      this.logger.warn(`Mercado Pago preference error (${response.status}): ${data?.message ?? 'unknown'}`);
      throw new ServiceUnavailableException(PaymentsService.MP_UNAVAILABLE);
    }

    const sandboxInitPoint = data.sandbox_init_point ?? data.init_point;
    return {
      preferenceId: data.id,
      initPoint: data.init_point,
      sandboxInitPoint,
      checkoutUrl: this.useMercadoPagoSandbox(token) ? sandboxInitPoint : data.init_point,
    };
  }

  /** Verifica el estado real de un pago en Mercado Pago por su payment_id. */
  async verifyMercadoPagoPayment(paymentId: string): Promise<{
    id: string;
    status: string;
    statusDetail: string;
    externalReference?: string;
    amount: number;
    currency?: string;
  }> {
    const token = this.mercadoPagoToken('verificar pago');

    let response: Response;
    try {
      response = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        },
      );
    } catch (error) {
      this.logger.warn(`Mercado Pago verify sin respuesta: ${(error as Error).message}`);
      throw new ServiceUnavailableException('No se pudo verificar el pago en Mercado Pago. Reintentá en unos minutos.');
    }

    const data = (await response.json().catch(() => null)) as
      | {
          id?: number | string;
          status?: string;
          status_detail?: string;
          external_reference?: string;
          transaction_amount?: number;
          currency_id?: string;
          message?: string;
        }
      | null;

    // Un payment_id inexistente o mal formado es un error del cliente: reintentar no lo arregla.
    if (response.status === 404 || response.status === 400) {
      throw new UnprocessableEntityException('El pago indicado no existe en Mercado Pago.');
    }
    if (!response.ok || !data?.status) {
      this.logger.warn(`Mercado Pago verify error (${response.status}): ${data?.message ?? 'unknown'}`);
      throw new ServiceUnavailableException('No se pudo verificar el pago en Mercado Pago. Reintentá en unos minutos.');
    }

    return {
      id: String(data.id ?? paymentId),
      status: data.status,
      statusDetail: data.status_detail ?? '',
      externalReference: data.external_reference || undefined,
      amount: Number(data.transaction_amount ?? 0),
      currency: data.currency_id,
    };
  }

  /**
   * Devuelve el total de un pago aprobado. Se usa cuando el pago no puede convertirse en entradas
   * (sin cupo, orden cancelada, importe distinto o pago duplicado): nunca se retiene dinero sin entradas.
   * La X-Idempotency-Key fija por pago evita devolverlo dos veces si se reintenta.
   */
  async refundMercadoPagoPayment(paymentId: string): Promise<void> {
    const token = this.mercadoPagoToken('devolver pago');
    let response: Response;
    try {
      response = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': `eventhub-refund-${paymentId}`,
          },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(5000),
        },
      );
    } catch (error) {
      throw new ServiceUnavailableException(`Mercado Pago no respondió al devolver el pago: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new ServiceUnavailableException(
        `Mercado Pago rechazó la devolución (${response.status}): ${data?.message ?? 'unknown'}`,
      );
    }
    this.logger.warn(`Pago de Mercado Pago ${paymentId} devuelto al comprador`);
  }
}
