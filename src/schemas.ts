/** OpenAPI / JSON-schema fragments shared by routes (documentation + request validation). */
export const errorSchema = {
  type: 'object',
  description: 'Every error uses this shape',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string', example: 'ILLEGAL_TRANSITION' },
        message: { type: 'string' },
        details: {},
        request_id: { type: 'string' },
      },
    },
  },
} as const;

export const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, errorSchema]));

export const latLng = { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } } as const;
export const uuidParam = (...names: string[]) => ({
  type: 'object',
  required: names,
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string', format: 'uuid' }])),
});

export const etaSchema = {
  type: 'object',
  properties: {
    stage: { type: 'string', enum: ['awaiting_payment_or_acceptance', 'preparing', 'finding_rider', 'rider_to_restaurant', 'rider_to_customer', 'delivered', 'cancelled'] },
    eta_seconds: { type: 'integer', nullable: true }, eta_at: { type: 'string', nullable: true },
    distance_remaining_m: { type: 'integer', nullable: true }, speed_mps: { type: 'number' },
    promised_at: { type: 'string' }, is_late: { type: 'boolean' }, computed_at: { type: 'string' },
  },
} as const;

export const orderSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
    total: { type: 'number', example: 523.5 },
    subtotal: { type: 'number' }, delivery_fee: { type: 'number' }, surge_multiplier: { type: 'number' }, currency: { type: 'string' },
    payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] },
    customer_id: { type: 'string' }, restaurant_id: { type: 'string' }, rider_id: { type: 'string', nullable: true },
    items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, qty: { type: 'integer' }, price: { type: 'number' } } } },
    pickup: latLng, dropoff: latLng, promised_at: { type: 'string' },
    timestamps: { type: 'object', additionalProperties: { type: 'string', nullable: true } },
    rider: { type: 'object', nullable: true, properties: { id: { type: 'string' }, location: { type: 'object', nullable: true, properties: { lat: { type: 'number' }, lng: { type: 'number' }, heading: { type: 'number', nullable: true }, speed_mps: { type: 'number', nullable: true }, updated_at: { type: 'string' } } } } },
    eta: etaSchema,
  },
} as const;

export const bearer = [{ bearerAuth: [] }];
