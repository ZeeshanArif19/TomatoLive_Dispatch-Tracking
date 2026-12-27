export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live — Order Dispatch & Live Tracking API',
    version: '1.0.0',
    description:
      'Competition-grade backend for order lifecycle management, concurrency-safe asynchronous rider dispatch, live SSE tracking, secure payment webhooks, and grounded AI support.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'object' },
            },
            required: ['code', 'message', 'details'],
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
          total: { type: 'number', example: 250.0 },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          assigned_rider_id: { type: 'string', format: 'uuid', nullable: true },
          delivery_lat: { type: 'number' },
          delivery_lng: { type: 'number' },
        },
        required: ['id', 'status', 'total'],
      },
      RiderOffersResponse: {
        type: 'object',
        properties: {
          offers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                offer_id: { type: 'string', format: 'uuid' },
                order_id: { type: 'string', format: 'uuid' },
              },
              required: ['offer_id', 'order_id'],
            },
          },
        },
        required: ['offers'],
      },
      EvalActorsRequest: {
        type: 'object',
        properties: {
          riders: { type: 'integer', example: 100 },
          restaurants: { type: 'integer', example: 10 },
          customers: { type: 'integer', example: 50 },
          near: {
            type: 'object',
            properties: {
              lat: { type: 'number', example: 31.224 },
              lng: { type: 'number', example: 75.701 },
            },
            required: ['lat', 'lng'],
          },
          rider_capacity: { type: 'integer', example: 2 },
        },
        required: ['near'],
      },
      EvalActorsResponse: {
        type: 'object',
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
                capacity: { type: 'integer' },
              },
              required: ['id', 'token', 'capacity'],
            },
          },
          restaurants: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
              },
              required: ['id', 'token'],
            },
          },
          customers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                token: { type: 'string' },
              },
              required: ['id', 'token'],
            },
          },
        },
      },
    },
  },
  paths: {
    '/': {
      get: {
        summary: 'Service info and links to docs/health endpoints',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/health': {
      get: {
        summary: 'Liveness check',
        responses: { '200': { description: 'OK' } },
      },
    },
    '/ready': {
      get: {
        summary: 'Readiness check (PostgreSQL & Redis)',
        responses: { '200': { description: 'Ready' }, '503': { description: 'Unavailable' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user account',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Registered' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive a JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Authenticated' }, '401': { description: 'Invalid credentials' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items', 'delivery_lat', 'delivery_lng'],
                properties: {
                  restaurant_id: { type: 'string', format: 'uuid' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['menu_item_id', 'quantity'],
                      properties: {
                        menu_item_id: { type: 'string', format: 'uuid' },
                        quantity: { type: 'integer', minimum: 1 },
                      },
                    },
                  },
                  delivery_lat: { type: 'number' },
                  delivery_lng: { type: 'number' },
                  delivery_address: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '200': { description: 'Idempotent replay', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '409': { description: 'Idempotency conflict' },
        },
      },
      get: {
        summary: 'List orders visible to the authenticated user',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'List of orders' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get single order by ID',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'Order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '403': { description: 'Forbidden' },
          '404': { description: 'Not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status according to role and state machine',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated order', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '403': { description: 'Role forbidden' },
          '409': { description: 'Invalid transition or unpaid order' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live tracking Server-Sent Events (SSE) stream',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': { description: 'text/event-stream of snapshot, location, status, and assignment events' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook (HMAC-SHA256 over t.<rawBody>)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hex>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', example: 250.0 },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Processed or idempotent duplicate' },
          '401': { description: 'Invalid or stale signature' },
          '422': { description: 'Payment amount mismatch' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping into Redis GEO',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location updated' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'Get pending offers for authenticated rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Pending offers',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/RiderOffersResponse' } } },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a pending offer',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Expired, already processed, or already assigned' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        summary: 'Reject a pending offer and release reserved capacity',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: { '200': { description: 'Offer rejected' }, '409': { description: 'Not pending' } },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support assistant (OpenAI tool calling with deterministic fallback)',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string', format: 'uuid' },
                  question: { type: 'string', example: 'Where is my order?' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer' } },
      },
    },
    '/api/support/delays/summary': {
      get: {
        summary: 'Aggregated delay classifications (ADMIN only)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay summary' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Create evaluation actors (requires EVAL_ACTORS_ENABLED=true)',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/EvalActorsRequest' } } },
        },
        responses: {
          '201': {
            description: 'Created actors and JWTs',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/EvalActorsResponse' } } },
          },
          '404': { description: 'Disabled when EVAL_ACTORS_ENABLED is false' },
        },
      },
    },
  },
};
