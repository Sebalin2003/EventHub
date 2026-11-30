/**
 * Contrato OpenAPI 3.1 publicado por EventHub.
 *
 * Es la fuente de verdad para las pruebas de contrato (Eje B): el test
 * `test/contract.e2e-spec.ts` valida respuestas reales contra estos schemas y
 * `scripts/export-openapi.mjs` genera `docs/contracts/openapi.json`.
 */
export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'EventHub API',
    version: '1.0.0',
    description:
      'API de venta de entradas con reservas de inventario, pagos SOAP resilientes y check-in. ' +
      'Los errores siguen RFC 9457 (application/problem+json).',
  },
  servers: [{ url: 'http://localhost:3000', description: 'Desarrollo local' }],
  tags: [
    { name: 'Auth' },
    { name: 'Eventos' },
    { name: 'Inventario' },
    { name: 'Órdenes' },
    { name: 'Pagos' },
    { name: 'Tickets' },
    { name: 'Check-in' },
    { name: 'Favoritos' },
    { name: 'IA' },
  ],
  paths: {
    '/': {
      get: {
        tags: ['Eventos'],
        summary: 'Healthcheck simple',
        responses: {
          '200': { description: 'Servicio activo', content: { 'text/plain': { schema: { type: 'string' } } } },
        },
      },
    },
    '/openapi.json': {
      get: {
        tags: ['Eventos'],
        summary: 'Documento OpenAPI publicado',
        responses: { '200': { description: 'Contrato OpenAPI', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
    '/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Registrar usuario',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/RegisterRequest' } } } },
        responses: {
          '201': { description: 'Usuario creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Iniciar sesión',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/LoginRequest' } } } },
        responses: {
          '200': { description: 'Token JWT', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthResponse' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '429': { description: 'Rate limit excedido', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
        },
      },
    },
    '/events': {
      get: {
        tags: ['Eventos'],
        summary: 'Listar eventos visibles',
        responses: {
          '200': { description: 'Catálogo', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Event' } } } } },
          '500': { $ref: '#/components/responses/InternalError' },
        },
      },
      post: {
        tags: ['Eventos'],
        summary: 'Crear evento (admin)',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateEventRequest' } } } },
        responses: {
          '201': { description: 'Evento creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/events/{id}': {
      get: {
        tags: ['Eventos'],
        summary: 'Obtener evento',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Evento', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      patch: {
        tags: ['Eventos'],
        summary: 'Actualizar evento (admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/UpdateEventRequest' } } } },
        responses: {
          '200': { description: 'Evento actualizado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      delete: {
        tags: ['Eventos'],
        summary: 'Eliminar evento (admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Eliminado' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/organizer/events': {
      get: {
        tags: ['Eventos'],
        summary: 'Listar eventos del organizador',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Eventos propios', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Event' } } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
      post: {
        tags: ['Eventos'],
        summary: 'Crear evento como organizador',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateEventRequest' } } } },
        responses: {
          '201': { description: 'Evento creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/organizer/events/{eventId}': {
      patch: {
        tags: ['Eventos'],
        summary: 'Editar evento propio',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/UpdateEventRequest' } } } },
        responses: {
          '200': { description: 'Evento actualizado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/organizer/events/{eventId}/publish': {
      post: {
        tags: ['Eventos'],
        summary: 'Publicar evento propio',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '201': { description: 'Evento publicado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/organizer/events/{eventId}/cancel': {
      post: {
        tags: ['Eventos'],
        summary: 'Cancelar evento propio',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '201': { description: 'Evento cancelado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/inventory/{eventId}': {
      get: {
        tags: ['Inventario'],
        summary: 'Consultar disponibilidad',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Disponibilidad', content: { 'application/json': { schema: { $ref: '#/components/schemas/InventoryStatus' } } } },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
      put: {
        tags: ['Inventario'],
        summary: 'Ajustar disponibilidad',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SetInventoryRequest' } } } },
        responses: {
          '200': { description: 'Disponibilidad actualizada', content: { 'application/json': { schema: { $ref: '#/components/schemas/InventoryStatus' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/inventory/{eventId}/holds': {
      post: {
        tags: ['Inventario'],
        summary: 'Crear reserva temporal',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateHoldRequest' } } } },
        responses: {
          '201': { description: 'Hold creado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Hold' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/inventory/{eventId}/holds/{holdId}': {
      delete: {
        tags: ['Inventario'],
        summary: 'Liberar reserva',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'eventId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'holdId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Hold liberado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Hold' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/inventory/{eventId}/holds/{holdId}/commit': {
      post: {
        tags: ['Inventario'],
        summary: 'Confirmar reserva',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'eventId', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'holdId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '201': { description: 'Hold confirmado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Hold' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
          '410': { description: 'Reserva expirada', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
        },
      },
    },
    '/orders': {
      get: {
        tags: ['Órdenes'],
        summary: 'Listar órdenes propias',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Órdenes', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Order' } } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
      post: {
        tags: ['Órdenes'],
        summary: 'Crear orden (idempotente con Idempotency-Key)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateOrderRequest' } } } },
        responses: {
          '201': { description: 'Orden creada', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/orders/{id}': {
      get: {
        tags: ['Órdenes'],
        summary: 'Obtener orden propia',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Orden', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/orders/{id}/pay': {
      post: {
        tags: ['Órdenes'],
        summary: 'Pagar orden',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'If-Match', in: 'header', required: false, schema: { type: 'string' } },
        ],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/PayOrderRequest' } } } },
        responses: {
          '201': { description: 'Orden pagada', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '402': { description: 'Pago rechazado', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
          '409': { $ref: '#/components/responses/Conflict' },
          '412': { description: 'ETag desactualizado', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
        },
      },
    },
    '/orders/{id}/cancel': {
      post: {
        tags: ['Órdenes'],
        summary: 'Cancelar orden',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'If-Match', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '201': { description: 'Orden cancelada', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '409': { $ref: '#/components/responses/Conflict' },
          '412': { description: 'ETag desactualizado', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
        },
      },
      patch: {
        tags: ['Órdenes'],
        summary: 'Cancelar orden (alias PATCH)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'If-Match', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Orden cancelada', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '409': { $ref: '#/components/responses/Conflict' },
          '412': { description: 'ETag desactualizado', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
        },
      },
    },
    '/orders/{id}/refund': {
      patch: {
        tags: ['Órdenes'],
        summary: 'Reembolsar orden pagada (admin u organizador del evento)',
        description: 'Cancela las entradas sin usar y devuelve el cupo. Rechaza con 409 si alguna entrada ya se usó.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'If-Match', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Orden reembolsada', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
          '412': { description: 'ETag desactualizado', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
        },
      },
    },
    '/payments/process': {
      post: {
        tags: ['Pagos'],
        summary: 'Procesar pago SOAP directo (solo admin, diagnóstico)',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentRequest' } } } },
        responses: {
          '200': { description: 'Resultado del pago', content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/payments': {
      post: {
        tags: ['Pagos'],
        summary: 'Procesar pago directo (solo admin)',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentDto' } } } },
        responses: {
          '201': { description: 'Resultado', content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentApproval' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/payments/circuit-breaker': {
      get: {
        tags: ['Pagos'],
        summary: 'Estado del circuit breaker (solo admin)',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Estado', content: { 'application/json': { schema: { $ref: '#/components/schemas/CircuitBreakerStatus' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '500': { $ref: '#/components/responses/InternalError' },
        },
      },
    },
    '/tickets': {
      post: {
        tags: ['Tickets'],
        summary: 'Emitir tickets (admin)',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/EmitTicketsRequest' } } } },
        responses: {
          '201': { description: 'Tickets emitidos', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Ticket' } } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/tickets/me': {
      get: {
        tags: ['Tickets'],
        summary: 'Listar tickets propios',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Tickets', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Ticket' } } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/tickets/user/{userId}': {
      get: {
        tags: ['Tickets'],
        summary: 'Listar tickets de otro usuario (admin/staff)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Tickets', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Ticket' } } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/tickets/{id}': {
      get: {
        tags: ['Tickets'],
        summary: 'Obtener ticket por id o código',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Ticket', content: { 'application/json': { schema: { $ref: '#/components/schemas/Ticket' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/tickets/{id}/cancel': {
      patch: {
        tags: ['Tickets'],
        summary: 'Cancelar ticket',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Ticket cancelado', content: { 'application/json': { schema: { $ref: '#/components/schemas/Ticket' } } } },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/check-in/{ticketId}/scan': {
      post: {
        tags: ['Check-in'],
        summary: 'Escanear entrada (staff/organizador/admin)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'ticketId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ScanRequest' } } } },
        responses: {
          '201': { description: 'Entrada válida', content: { 'application/json': { schema: { $ref: '#/components/schemas/ScanResult' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/check-in/events/{eventId}/attendees': {
      get: {
        tags: ['Check-in'],
        summary: 'Lista de ingreso del evento (staff/admin, o el organizador dueño)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' }, description: 'UUID o legacyId' }],
        responses: {
          '200': { description: 'Entradas del evento con su titular y estado', content: { 'application/json': { schema: { $ref: '#/components/schemas/EventAttendees' } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/backoffice/orders': {
      get: {
        tags: ['Órdenes'],
        summary: 'Ventas y pagos (admin: todas; organizador: solo sus eventos)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'query', required: false, schema: { type: 'string' }, description: 'Filtra por evento (UUID o legacyId)' }],
        responses: {
          '200': { description: 'Órdenes con comprador, método de pago y entradas', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/BackofficeOrder' } } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/me/favorites': {
      get: {
        tags: ['Favoritos'],
        summary: 'Listar favoritos',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': { description: 'Favoritos', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Favorite' } } } } },
          '401': { $ref: '#/components/responses/Unauthorized' },
        },
      },
    },
    '/me/favorites/{eventId}': {
      put: {
        tags: ['Favoritos'],
        summary: 'Agregar favorito',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Favorito', content: { 'application/json': { schema: { $ref: '#/components/schemas/Favorite' } } } },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
      delete: {
        tags: ['Favoritos'],
        summary: 'Quitar favorito',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'eventId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Favorito eliminado' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/ai/advisor': {
      post: {
        tags: ['IA'],
        summary: 'Asesor de eventos con IA',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/AiAdvisorRequest' } } } },
        responses: {
          '201': { description: 'Recomendación', content: { 'application/json': { schema: { $ref: '#/components/schemas/AiAdvisorResponse' } } } },
          '400': { $ref: '#/components/responses/BadRequest' },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    responses: {
      BadRequest: { description: 'Solicitud inválida', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
      Unauthorized: { description: 'No autenticado', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
      Forbidden: { description: 'Sin permisos', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
      NotFound: { description: 'Recurso inexistente', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
      Conflict: { description: 'Conflicto de estado o transición inválida', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
      InternalError: { description: 'Error interno del servidor', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } },
    },
    schemas: {
      ProblemDetails: {
        type: 'object',
        required: ['type', 'title', 'status', 'detail', 'instance', 'timestamp'],
        properties: {
          type: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'integer' },
          detail: { type: 'string' },
          instance: { type: 'string' },
          timestamp: { type: 'string', format: 'date-time' },
          invalidParams: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'reason'],
              properties: { name: { type: 'string' }, reason: { type: 'string' } },
            },
          },
        },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password', 'firstName', 'lastName'],
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 6 },
          firstName: { type: 'string' },
          lastName: { type: 'string' },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } },
      },
      User: {
        type: 'object',
        required: ['id', 'email', 'firstName', 'lastName', 'role'],
        properties: {
          id: { type: 'string' },
          email: { type: 'string', format: 'email' },
          firstName: { type: 'string' },
          lastName: { type: 'string' },
          role: { type: 'string', enum: ['attendee', 'organizer', 'staff', 'admin'] },
          createdAt: { type: ['string', 'null'], format: 'date-time' },
          updatedAt: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      AuthResponse: {
        type: 'object',
        required: ['accessToken', 'user'],
        properties: { accessToken: { type: 'string' }, user: { $ref: '#/components/schemas/User' } },
      },
      TicketType: {
        type: 'object',
        required: ['id', 'name', 'price', 'totalQuantity', 'sold', 'status'],
        properties: {
          id: { type: 'string' },
          eventId: { type: ['string', 'null'] },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          price: { type: ['number', 'string'] },
          totalQuantity: { type: 'integer' },
          sold: { type: 'integer' },
          status: { type: 'string', enum: ['DISPONIBLE', 'VENDIDO'] },
        },
      },
      Event: {
        type: 'object',
        required: ['id', 'title', 'date', 'status', 'organizerId', 'ticketTypes'],
        properties: {
          id: { type: 'string' },
          legacyId: { type: ['string', 'null'] },
          title: { type: 'string' },
          description: { type: ['string', 'null'] },
          category: { type: ['string', 'null'] },
          modality: { type: ['string', 'null'] },
          date: { type: 'string', format: 'date-time' },
          endDate: { type: ['string', 'null'], format: 'date-time' },
          duration: { type: ['integer', 'null'] },
          venue: { type: ['string', 'null'] },
          location: { type: ['string', 'null'] },
          city: { type: ['string', 'null'] },
          capacity: { type: ['integer', 'null'] },
          registered: { type: ['integer', 'null'] },
          featured: { type: ['boolean', 'null'] },
          imageUrl: { type: ['string', 'null'] },
          organizerId: { type: 'string' },
          organizerName: { type: ['string', 'null'] },
          status: { type: 'string', enum: ['draft', 'published', 'cancelled', 'completed'] },
          lat: { type: ['number', 'null'] },
          lon: { type: ['number', 'null'] },
          ticketTypes: { type: 'array', items: { $ref: '#/components/schemas/TicketType' } },
        },
      },
      CreateEventRequest: {
        type: 'object',
        required: ['title'],
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          category: { type: 'string' },
          modality: { type: 'string' },
          date: { type: 'string' },
          endDate: { type: 'string' },
          venue: { type: 'string' },
          location: { type: 'string' },
          city: { type: 'string' },
          capacity: { type: 'integer' },
          ticketTypes: { type: 'array', items: { $ref: '#/components/schemas/TicketType' } },
        },
      },
      UpdateEventRequest: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          date: { type: 'string' },
          endDate: { type: 'string' },
          location: { type: 'string' },
          duration: { type: 'integer' },
          ticketTypes: { type: 'array', items: { $ref: '#/components/schemas/TicketType' } },
        },
      },
      InventoryStatus: {
        type: 'object',
        required: ['eventId', 'available', 'held', 'totalAvailable'],
        properties: {
          eventId: { type: 'string' },
          available: { type: 'integer' },
          held: { type: 'integer' },
          totalAvailable: { type: 'integer' },
        },
      },
      SetInventoryRequest: {
        type: 'object',
        required: ['available'],
        properties: { available: { type: 'integer', minimum: 0 } },
      },
      CreateHoldRequest: {
        type: 'object',
        required: ['quantity'],
        properties: { quantity: { type: 'integer', minimum: 1 }, ttlMs: { type: 'integer', minimum: 1 } },
      },
      Hold: {
        type: 'object',
        required: ['id', 'eventId', 'userId', 'quantity', 'status', 'createdAt', 'expiresAt'],
        properties: {
          id: { type: 'string' },
          eventId: { type: 'string' },
          userId: { type: 'string' },
          quantity: { type: 'integer' },
          status: { type: 'string', enum: ['active', 'released', 'committed'] },
          createdAt: { type: 'string', format: 'date-time' },
          expiresAt: { type: 'string', format: 'date-time' },
        },
      },
      OrderHold: {
        // Referencia que guarda la orden a los holds temporales de inventario.
        type: 'object',
        required: ['eventId', 'holdId', 'expiresAt'],
        properties: {
          eventId: { type: 'string' },
          holdId: { type: 'string' },
          expiresAt: { type: 'string', format: 'date-time' },
        },
      },
      OrderItem: {
        type: 'object',
        required: ['quantity', 'unitPrice', 'eventId'],
        properties: {
          id: { type: ['string', 'null'] },
          eventId: { type: 'string' },
          ticketTypeId: { type: ['string', 'null'] },
          ticketType: { type: ['string', 'null'] },
          quantity: { type: 'integer' },
          unitPrice: { type: ['number', 'string'] },
          subtotal: { type: ['number', 'string', 'null'] },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'userId', 'status', 'total', 'version', 'items'],
        properties: {
          id: { type: 'string' },
          userId: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'paid', 'cancelled', 'refunded'] },
          total: { type: ['number', 'string'] },
          version: { type: 'integer' },
          idempotencyKey: { type: ['string', 'null'] },
          holds: { type: 'array', items: { $ref: '#/components/schemas/OrderHold' } },
          items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
          tickets: { type: 'array', items: { $ref: '#/components/schemas/Ticket' } },
          createdAt: { type: ['string', 'null'], format: 'date-time' },
          updatedAt: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['items'],
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['eventId', 'ticketType', 'quantity'],
              properties: {
                eventId: { type: 'string' },
                ticketType: { type: 'string' },
                quantity: { type: 'integer', minimum: 1 },
                unitPrice: { type: 'number', minimum: 0 },
              },
            },
          },
        },
      },
      PayOrderRequest: {
        type: 'object',
        required: ['card'],
        properties: {
          card: {
            type: 'string',
            pattern: '^\\d(?: ?\\d){12,18}$',
            description: '13 a 19 dígitos (espacios opcionales) con dígito verificador de Luhn válido',
          },
          expiry: { type: 'string', pattern: '^(0[1-9]|1[0-2])/\\d{2}$', description: 'Opcional. MM/AA vigente (no vencida)' },
        },
      },
      BackofficeOrder: {
        type: 'object',
        required: ['id', 'status', 'total', 'buyer', 'items', 'tickets', 'createdAt'],
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'processing', 'paid', 'cancelled', 'refunded'] },
          total: { type: 'number' },
          paymentMethod: { type: ['string', 'null'], enum: ['card', 'mercadopago', null] },
          mpPaymentId: { type: ['string', 'null'] },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
          buyer: {
            type: 'object',
            required: ['id', 'name'],
            properties: { id: { type: 'string' }, name: { type: 'string' }, email: { type: ['string', 'null'] } },
          },
          event: {
            type: ['object', 'null'],
            properties: { id: { type: 'string' }, legacyId: { type: ['string', 'null'] }, title: { type: 'string' } },
          },
          items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
          tickets: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'code', 'status'],
              properties: {
                id: { type: 'string' },
                code: { type: 'string' },
                eventId: { type: 'string' },
                ticketType: { type: ['string', 'null'] },
                status: { type: 'string' },
                scannedAt: { type: ['string', 'null'], format: 'date-time' },
              },
            },
          },
        },
      },
      EventAttendees: {
        type: 'object',
        required: ['eventId', 'title', 'total', 'checkedIn', 'attendees'],
        properties: {
          eventId: { type: 'string' },
          title: { type: 'string' },
          total: { type: 'integer', description: 'Entradas no canceladas' },
          checkedIn: { type: 'integer', description: 'Entradas ya usadas en la puerta' },
          attendees: {
            type: 'array',
            items: {
              type: 'object',
              required: ['ticketId', 'code', 'status', 'holderName'],
              properties: {
                ticketId: { type: 'string' },
                code: { type: 'string' },
                orderId: { type: 'string' },
                ticketType: { type: ['string', 'null'] },
                status: { type: 'string' },
                scannedAt: { type: ['string', 'null'], format: 'date-time' },
                purchasedAt: { type: 'string', format: 'date-time' },
                holderName: { type: 'string' },
              },
            },
          },
        },
      },
      PaymentRequest: {
        type: 'object',
        required: ['orderId', 'amount', 'cardNumber'],
        properties: {
          orderId: { type: 'string' },
          amount: { type: 'number', exclusiveMinimum: 0 },
          cardNumber: { type: 'string' },
          cardHolder: { type: 'string' },
          simulateTimeout: { type: 'boolean' },
        },
      },
      PaymentDto: {
        type: 'object',
        required: ['amount', 'card'],
        properties: { amount: { type: 'number', exclusiveMinimum: 0 }, card: { type: 'string', pattern: '^[0-9 ]{12,23}$' } },
      },
      PaymentResult: {
        type: 'object',
        required: ['success', 'code', 'reason'],
        properties: {
          success: { type: 'boolean' },
          transactionId: { type: 'string' },
          authCode: { type: 'string' },
          code: { type: 'string' },
          reason: { type: 'string' },
          fallback: { type: 'boolean' },
          faultType: { type: 'string', enum: ['NONE', 'BUSINESS_FAULT', 'TECHNICAL_FAULT', 'TIMEOUT'] },
        },
      },
      PaymentApproval: {
        type: 'object',
        required: ['approved'],
        properties: { approved: { type: 'boolean' } },
      },
      CircuitBreakerStatus: {
        type: 'object',
        required: ['status', 'timestamp'],
        properties: {
          status: { type: 'string', enum: ['CLOSED', 'OPEN', 'HALF_OPEN'] },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
      EmitTicketsRequest: {
        type: 'object',
        required: ['orderId', 'eventId', 'userId'],
        properties: {
          orderId: { type: 'string' },
          eventId: { type: 'string' },
          userId: { type: 'string' },
          quantity: { type: 'integer', minimum: 1, maximum: 20 },
        },
      },
      Ticket: {
        type: 'object',
        required: ['id', 'orderId', 'eventId', 'userId', 'status', 'code'],
        properties: {
          id: { type: 'string' },
          orderId: { type: 'string' },
          eventId: { type: 'string' },
          userId: { type: 'string' },
          ticketType: { type: ['string', 'null'] },
          status: { type: 'string', enum: ['ISSUED', 'USED', 'CANCELLED', 'SCANNED'] },
          code: { type: 'string' },
          scannedAt: { type: ['string', 'null'], format: 'date-time' },
          createdAt: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      ScanRequest: {
        type: 'object',
        required: ['eventId'],
        properties: { eventId: { type: 'string', description: 'UUID o legacyId del evento en el que se valida la entrada' } },
      },
      ScanResult: {
        type: 'object',
        required: ['success', 'result', 'ticketId', 'message'],
        properties: {
          success: { type: 'boolean' },
          result: { type: 'string', enum: ['ENTRADA_VALIDA', 'ENTRADA_YA_UTILIZADA', 'ENTRADA_INVALIDA', 'ENTRADA_EVENTO_INCORRECTO'] },
          ticketId: { type: 'string' },
          code: { type: ['string', 'null'] },
          eventId: { type: ['string', 'null'] },
          scannedAt: { type: ['string', 'null'], format: 'date-time' },
          message: { type: 'string' },
        },
      },
      Favorite: {
        type: 'object',
        properties: {
          id: { type: ['string', 'null'] },
          userId: { type: 'string' },
          eventId: { type: 'string' },
        },
      },
      AiAdvisorRequest: {
        type: 'object',
        required: ['query'],
        properties: { query: { type: 'string' }, budget: { type: 'number' }, city: { type: 'string' } },
      },
      AiAdvisorResponse: {
        type: 'object',
        required: ['success', 'reply', 'category'],
        properties: {
          success: { type: 'boolean' },
          reply: { type: 'string' },
          category: {
            type: 'string',
            enum: ['RECOMMENDATION', 'EVENT_INFO', 'SECURITY_BLOCKED', 'GUARDRAIL_TRIGGERED', 'FALLBACK'],
          },
          guardrailApplied: { type: 'boolean' },
          fallbackApplied: { type: 'boolean' },
          sanitizedPii: { type: 'boolean' },
        },
      },
    },
  },
} as const;
