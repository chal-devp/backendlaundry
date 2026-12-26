import fs from 'node:fs';
import path from 'node:path';

const schemas = {
  Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} } } } },
  User: { type: 'object', required: ['id','email','phone','name','role'], properties: { id: { type: 'string', format: 'uuid' }, email: { type: 'string' }, phone: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', enum: ['CUSTOMER','DELIVERY_AGENT','BUSINESS_OWNER','STAFF','ADMIN'] }, isActive: { type: 'boolean' }, phoneVerifiedAt: { type: 'string', nullable: true }, language: { type: 'string' }, approvalStatus: { type: 'string', enum: ['PENDING','APPROVED','REJECTED'] }, approvalNote: { type: 'string', nullable: true }, approvalReviewedAt: { type: 'string', format: 'date-time', nullable: true } } },
  AuthResponse: { type: 'object', required: ['accessToken','refreshToken','user'], properties: { accessToken: { type: 'string' }, refreshToken: { type: 'string' }, tokenType: { type: 'string' }, expiresIn: { type: 'number' }, user: { $ref: '#/components/schemas/User' } } },
  Service: { type: 'object', required: ['id','businessId','category','name','price','unit'], properties: { id: { type: 'string' }, businessId: { type: 'string' }, category: { type: 'string', enum: ['REGULAR_WASH','WASH_AND_IRON','DRY_CLEANING','IRONING_ONLY','EXPRESS','BEDDING','SHOE_CLEANING'] }, name: { type: 'string' }, description: { type: 'string' }, price: { type: 'number' }, unit: { type: 'string', enum: ['PER_KG','PER_ITEM'] }, processingHours: { type: 'integer' }, isActive: { type: 'boolean' } } },
  Business: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, status: { type: 'string', enum: ['PENDING','ACTIVE','SUSPENDED'] }, addressLine: { type: 'string' }, latitude: { type: 'number' }, longitude: { type: 'number' }, ratingAverage: { type: 'number' }, deliveryFee: { type: 'number' }, minimumOrder: { type: 'number' }, services: { type: 'array', items: { $ref: '#/components/schemas/Service' } } } },
  OrderItemInput: { type: 'object', required: ['serviceId','clothingCategory','quantity','weightKg'], properties: { serviceId: { type: 'string' }, clothingCategory: { type: 'string' }, quantity: { type: 'integer', minimum: 1 }, weightKg: { type: 'number', minimum: 0 } } },
  CreateOrderRequest: { type: 'object', required: ['businessId','items','pickupAt','paymentMethod'], properties: { businessId: { type: 'string' }, items: { type: 'array', items: { $ref: '#/components/schemas/OrderItemInput' } }, pickupAddressId: { type: 'string' }, deliveryAddressId: { type: 'string' }, pickupAt: { type: 'string', format: 'date-time' }, deliveryPreference: { type: 'string', enum: ['STANDARD','EXPRESS','SCHEDULED'] }, specialInstructions: { type: 'string' }, paymentMethod: { type: 'string', enum: ['CASH_ON_DELIVERY','TELEBIRR','CBE_BIRR'] }, promoCode: { type: 'string' }, idempotencyKey: { type: 'string' } } },
  Order: { type: 'object', properties: { id: { type: 'string' }, orderNumber: { type: 'string' }, status: { type: 'string' }, subtotal: { type: 'number' }, deliveryFee: { type: 'number' }, discount: { type: 'number' }, total: { type: 'number' }, currency: { type: 'string' }, pickupAt: { type: 'string' }, items: { type: 'array', items: { type: 'object' } }, statusHistory: { type: 'array', items: { type: 'object' } }, tasks: { type: 'array', items: { type: 'object' } }, payments: { type: 'array', items: { type: 'object' } } } },
  Payment: { type: 'object', properties: { id: { type: 'string' }, orderId: { type: 'string' }, method: { type: 'string', enum: ['CASH_ON_DELIVERY','TELEBIRR','CBE_BIRR'] }, status: { type: 'string', enum: ['PENDING','PROCESSING','REQUIRES_ACTION','PAID','FAILED','REFUNDED','CANCELLED'] }, amount: { type: 'number' }, checkoutUrl: { type: 'string', nullable: true }, paidAt: { type: 'string', nullable: true } } }
};

const routes = [
  ['get','/health','System','Readiness health check',false], ['get','/ready','System','Database readiness',false],
  ['post','/auth/register','Auth','Register customer, agent, or laundry owner',false], ['post','/auth/login','Auth','Sign in and receive rotating tokens',false],
  ['post','/auth/refresh','Auth','Rotate refresh token and detect replay',false], ['post','/auth/logout','Auth','Revoke refresh token',false],
  ['get','/auth/me','Auth','Current profile'], ['patch','/auth/me','Auth','Update name, language, or avatar (phone changes require OTP verification)'],
  ['post','/auth/password/change','Auth','Change password and revoke all sessions on every device'], ['post','/auth/phone/request-code','Auth','Request phone verification SMS OTP'],
  ['post','/auth/phone/verify','Auth','Verify phone OTP'], ['post','/auth/password/forgot','Auth','Request password reset OTP',false],
  ['post','/auth/password/reset','Auth','Reset password with SMS OTP',false],
  ['get','/auth/addresses','Profile','List saved addresses'], ['post','/auth/addresses','Profile','Save address with GPS coordinates'],
  ['patch','/auth/addresses/{id}','Profile','Update saved address'], ['delete','/auth/addresses/{id}','Profile','Delete saved address'],
  ['get','/businesses','Catalog','Search and list nearby active laundries',false,['q','category','lat','lng','page','limit']], ['get','/businesses/{id}','Catalog','Laundry detail with services and reviews',false],
  ['get','/businesses/{id}/services','Catalog','Active services for a laundry',false], ['get','/services','Catalog','Search active service catalog',false,['businessId','category','q']],
  ['get','/promotions','Catalog','Active promotions',false], ['get','/reviews/business/{businessId}','Reviews','Public laundry reviews',false], ['get','/reviews/mine','Reviews','Current customer reviews'], ['post','/reviews','Reviews','Review a delivered order'],
  ['get','/orders','Orders','Role-scoped order list',true,['status','page','limit']], ['post','/orders','Orders','Create idempotent booking (Idempotency-Key header or body)'],
  ['get','/orders/{id}','Orders','Order detail and tracking data'], ['post','/orders/{id}/cancel','Orders','Customer cancel before pickup assignment'],
  ['post','/payments/initiate','Payments','Initiate COD or online provider checkout'], ['get','/payments','Payments','Role-scoped payment transaction history',true,['status']], ['get','/payments/{id}','Payments','Payment detail'],
  ['post','/payments/{id}/confirm-cash','Payments','Staff/owner/admin confirm collected COD cash'], ['get','/payments/{id}/receipt','Payments','Paid-only digital receipt JSON'], ['get','/payments/{id}/receipt.html','Payments','Paid-only printable HTML receipt'],
  ['post','/payments/webhooks/telebirr','Webhooks','Signed Telebirr callback (RSA verified)',false], ['post','/payments/webhooks/cbe-birr','Webhooks','Signed CBE Birr callback (HMAC verified)',false],
  ['get','/notifications','Notifications','List notifications'], ['post','/notifications/{id}/read','Notifications','Mark one notification read'], ['post','/notifications/read-all','Notifications','Mark all notifications read'],
  ['post','/notifications/devices','Notifications','Register FCM device token'], ['delete','/notifications/devices/{token}','Notifications','Unregister FCM device token'],
  ['get','/agent/tasks','Delivery agent','Assigned pickup and delivery tasks'], ['get','/agent/history','Delivery agent','Task history'], ['post','/agent/tasks/{id}/accept','Delivery agent','Accept assigned task'],
  ['post','/agent/tasks/{id}/reject','Delivery agent','Reject eligible task with reason'], ['post','/agent/tasks/{id}/progress','Delivery agent','Actions: COLLECTED, START_DELIVERY, DELIVERED'],
  ['post','/agent/location','Delivery agent','Publish live GPS coordinates'], ['get','/agent/earnings','Delivery agent','Earnings summary and daily series'],
  ['get','/business/profile','Business','Business profile and staff permissions'], ['patch','/business/profile','Business','Update business profile'],
  ['get','/business/dashboard','Business','Revenue, order counts, and recent orders'], ['get','/business/orders','Business','Business orders by status',true,['status']],
  ['post','/business/orders/{id}/status','Business','Accept, reject, or advance laundry processing status'], ['post','/business/orders/{id}/assign-agent','Business','Assign PICKUP or DELIVERY agent'],
  ['get','/business/services','Business','List own services'], ['post','/business/services','Business','Create service'], ['patch','/business/services/{serviceId}','Business','Update price/service'], ['delete','/business/services/{serviceId}','Business','Deactivate service'],
  ['get','/business/agents','Business','Available delivery agents'], ['get','/business/staff','Business','List staff memberships'], ['post','/business/staff','Business','Create staff account (owner only)'], ['patch','/business/staff/{membershipId}','Business','Update staff status/permissions (owner only)'],
  ['get','/admin/overview','Admin','Admin KPIs and recent orders'], ['get','/admin/users','Admin','List users'], ['patch','/admin/users/{id}','Admin','Update user active state or role'],
  ['get','/admin/approvals','Admin','List operator approval requests with audit trail',true,['status']], ['post','/admin/approvals/{userId}','Admin','Approve or reject an operator account and write audit log'],
  ['get','/admin/businesses','Admin','List partner laundries'], ['patch','/admin/businesses/{id}','Admin','Approve or suspend laundry'],
  ['get','/admin/orders','Admin','All orders filtered'], ['post','/admin/orders/{id}/status','Admin','Administrative order status action'],
  ['get','/admin/payments','Admin','Payment ledger'], ['post','/admin/payments/{id}/refund','Admin','Request provider refund or mark verified offline cash refund'],
  ['get','/admin/reports/revenue','Admin','Settled revenue report'], ['get','/admin/support','Admin','List support tickets'], ['patch','/admin/support/{id}','Admin','Update ticket status'],
  ['get','/support','Support','My support tickets'], ['post','/support','Support','Create support ticket']
];

const paths = {};
const refFor = tag => ({ Auth: 'AuthResponse', Catalog: 'Business', Orders: 'Order', Payments: 'Payment', Profile: 'User' }[tag]);
for (const [method, rawPath, tag, summary, auth = true, query = []] of routes) {
  const p = rawPath === '/health' || rawPath === '/ready' ? rawPath : `/api/v1${rawPath}`;
  paths[p] ||= {};
  const operation = {
    tags: [tag], summary,
    ...(auth ? { security: [{ bearerAuth: [] }] } : { security: [] }),
    responses: { '200': { description: 'Success', content: { 'application/json': { schema: refFor(tag) ? { $ref: `#/components/schemas/${refFor(tag)}` } : { type: 'object' } } } }, '400': { description: 'Bad request', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, '401': { description: 'Unauthenticated', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, '403': { description: 'Forbidden by role or operator approval gate (ACCOUNT_PENDING_APPROVAL / ACCOUNT_REJECTED)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, '409': { description: 'State conflict (ORDER_STATUS_UNCHANGED / CONCURRENT_ORDER_UPDATE / PAYMENT_IN_PROGRESS / IDEMPOTENCY_KEY_CONFLICT)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, '422': { description: 'Validation failed', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, '429': { description: 'Rate limited or OTP cooldown (OTP_RESEND_TOO_SOON / OTP_HOURLY_LIMIT)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } }
  };
  const params = [];
  for (const m of rawPath.matchAll(/\{([^}]+)\}/g)) params.push({ name: m[1], in: 'path', required: true, schema: { type: 'string' } });
  for (const q of query) params.push({ name: q, in: 'query', required: false, schema: { type: q === 'page' || q === 'limit' ? 'integer' : 'string' } });
  if (params.length) operation.parameters = params;
  if (!['get','delete'].includes(method) && rawPath !== '/health') {
    operation.requestBody = { required: rawPath !== '/auth/phone/request-code', content: { 'application/json': { schema: rawPath === '/orders' && method === 'post' ? { $ref: '#/components/schemas/CreateOrderRequest' } : { type: 'object', additionalProperties: true } } } };
  }
  if (rawPath === '/orders' && method === 'post') {
    operation.parameters = [...(operation.parameters || []), { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } }];
    operation.responses['201'] = { description: 'Order created (200 is returned for an idempotent replay)', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } };
  }
  paths[p][method] = operation;
}

const spec = {
  openapi: '3.0.3', info: { title: 'LaundryGo REST API', version: '1.0.0', description: 'Role-based REST API for the native Android customer, delivery-agent, and laundry-business apps plus the admin web console. Prices are ETB. Payment PAID states require verified provider callbacks or confirmed COD collection.' },
  servers: [{ url: '/', description: 'Current server origin' }],
  tags: [...new Set(routes.map(r => r[2]))].map(name => ({ name })),
  paths,
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas
  }
};
const out = JSON.stringify(spec, null, 2);
const root = path.resolve(process.cwd(), '..');
fs.writeFileSync(path.join(root, 'docs', 'openapi.json'), out);
fs.mkdirSync(path.resolve('public'), { recursive: true });
fs.writeFileSync(path.resolve('public/openapi.json'), out);
console.log(`Wrote OpenAPI 3.0.3 with ${Object.keys(paths).length} paths.`);
