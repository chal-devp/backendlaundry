import { PrismaClient, Prisma } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { pathToFileURL } from 'node:url';

const prisma = new PrismaClient();

const SERVICE_TEMPLATES = [
  { category: 'REGULAR_WASH', name: 'Regular Washing', description: 'Gentle machine wash, rinse, and fresh air or tumble dry for everyday wear.', price: 90, unit: 'PER_KG' as const, processingHours: 24 },
  { category: 'WASH_AND_IRON', name: 'Wash & Iron', description: 'Thorough wash, quality pressing, and neat folding or hanging.', price: 130, unit: 'PER_KG' as const, processingHours: 30 },
  { category: 'DRY_CLEANING', name: 'Dry Cleaning', description: 'Solvent-safe care for suits, delicate fabrics, and structured garments.', price: 220, unit: 'PER_ITEM' as const, processingHours: 48 },
  { category: 'IRONING_ONLY', name: 'Ironing Only', description: 'Crisp professional pressing with careful collar, cuff, and pleat finishing.', price: 35, unit: 'PER_ITEM' as const, processingHours: 16 },
  { category: 'EXPRESS', name: 'Express Laundry', description: 'Priority same-day wash and dry turnaround for urgent wardrobes.', price: 180, unit: 'PER_KG' as const, processingHours: 8 },
  { category: 'BEDDING', name: 'Blanket & Bedsheet Wash', description: 'High-capacity wash and high-temperature sanitizing for duvets, blankets, and linen.', price: 260, unit: 'PER_ITEM' as const, processingHours: 36 },
  { category: 'SHOE_CLEANING', name: 'Shoe Cleaning', description: 'Deep exterior cleaning, deodorizing, and sole restoration for sneakers and leather shoes.', price: 300, unit: 'PER_ITEM' as const, processingHours: 48 }
];

async function makeOrder(customerId: string, businessId: string, serviceIds: string[], targetStatus: string, hoursFromNow: number, key: string) {
  const idx = ['PENDING','CONFIRMED','PICKUP_ASSIGNED','PICKED_UP','RECEIVED_AT_LAUNDRY','WASHING','DRYING','IRONING','READY_FOR_DELIVERY','OUT_FOR_DELIVERY','DELIVERED'].indexOf(targetStatus);
  const flow = ['PENDING','CONFIRMED','PICKUP_ASSIGNED','PICKED_UP','RECEIVED_AT_LAUNDRY','WASHING','DRYING','IRONING','READY_FOR_DELIVERY','OUT_FOR_DELIVERY','DELIVERED'];
  const statuses = idx >= 0 ? flow.slice(0, idx + 1) : [targetStatus];
  const pickupAt = new Date(Date.now() + hoursFromNow * 3600_000);
  return prisma.order.create({
    data: {
      orderNumber: `LG-SEED-${key}`, customerId, businessId,
      pickupAddressSnapshot: { label: 'Home', line1: 'Bole, near Edna Mall', city: 'Addis Ababa', contactName: 'Selam Tesfaye', contactPhone: '+251911234567', latitude: 8.998, longitude: 38.789 },
      deliveryAddressSnapshot: { label: 'Office', line1: 'Kazanchis, Dembel area', city: 'Addis Ababa', contactName: 'Selam Tesfaye', contactPhone: '+251911234567', latitude: 9.014, longitude: 38.76 },
      pickupLatitude: 8.998, pickupLongitude: 38.789, deliveryLatitude: 9.014, deliveryLongitude: 38.76,
      pickupAt, specialInstructions: 'Use fragrance-free detergent if available.', subtotal: 650, deliveryFee: 60, discount: 0, total: 710,
      paymentMethod: 'CASH_ON_DELIVERY', status: targetStatus as never,
      completedAt: targetStatus === 'DELIVERED' ? new Date(Date.now() - 86400_000) : null,
      items: { create: [
        { serviceId: serviceIds[0], serviceName: 'Regular Washing', clothingCategory: 'MIXED', quantity: 1, weightKg: 5, unit: 'PER_KG', unitPrice: 90, lineTotal: 450 },
        { serviceId: serviceIds[1], serviceName: 'Wash & Iron', clothingCategory: 'SHIRTS', quantity: 2, weightKg: 1.5, unit: 'PER_KG', unitPrice: 130, lineTotal: 195 }
      ] },
      statusHistory: { create: statuses.map((s, i) => ({ toStatus: s as never, fromStatus: i > 0 ? statuses[i - 1] as never : null, note: i === 0 ? 'Booking placed' : 'Seed status', createdAt: new Date(pickupAt.getTime() + i * 60000) })) }
    }
  });
}

export async function seedDatabase() {
  if (await prisma.user.count() > 0) { console.log('Seed skipped: database already contains users'); return; }
  const password = process.env.SEED_PASSWORD || 'LaundryGo!123';
  const hash = await bcrypt.hash(password, 12);
  const [admin, owner, staff, agent1, agent2, customer] = await Promise.all([
    prisma.user.create({ data: { name: 'Amanuel Admin', email: 'admin@laundrygo.local', phone: '+251911000001', passwordHash: hash, role: 'ADMIN', phoneVerifiedAt: new Date() } }),
    prisma.user.create({ data: { name: 'Hiwot Bekele', email: 'owner@laundrygo.local', phone: '+251911000002', passwordHash: hash, role: 'BUSINESS_OWNER', phoneVerifiedAt: new Date() } }),
    prisma.user.create({ data: { name: 'Dawit Haile', email: 'staff@laundrygo.local', phone: '+251911000003', passwordHash: hash, role: 'STAFF', phoneVerifiedAt: new Date() } }),
    prisma.user.create({ data: { name: 'Yohannes Kassa', email: 'agent@laundrygo.local', phone: '+251911000004', passwordHash: hash, role: 'DELIVERY_AGENT', phoneVerifiedAt: new Date() } }),
    prisma.user.create({ data: { name: 'Meron Assefa', email: 'agent2@laundrygo.local', phone: '+251911000005', passwordHash: hash, role: 'DELIVERY_AGENT', phoneVerifiedAt: new Date() } }),
    prisma.user.create({ data: { name: 'Selam Tesfaye', email: 'customer@laundrygo.local', phone: '+251911234567', passwordHash: hash, role: 'CUSTOMER', phoneVerifiedAt: new Date() } })
  ]);
  const owner2 = await prisma.user.create({ data: { name: 'Biruk Mekonnen', email: 'owner2@laundrygo.local', phone: '+251911000006', passwordHash: hash, role: 'BUSINESS_OWNER', phoneVerifiedAt: new Date() } });
  const owner3 = await prisma.user.create({ data: { name: 'Saba Girma', email: 'owner3@laundrygo.local', phone: '+251911000007', passwordHash: hash, role: 'BUSINESS_OWNER', phoneVerifiedAt: new Date() } });

  const shops = await Promise.all([
    prisma.laundryBusiness.create({ data: { ownerId: owner.id, name: 'Bole Fresh Press', slug: 'bole-fresh-press', description: 'Precision garment care with hypoallergenic options and fast Bole pickup.', phone: '+251115550101', city: 'Addis Ababa', addressLine: 'Bole Road, near Friendship Hotel', latitude: 9.0015, longitude: 38.786, ratingAverage: 4.8, ratingCount: 128, deliveryFee: 60, minimumOrder: 200, deliveryPayout: 50, status: 'ACTIVE' } }),
    prisma.laundryBusiness.create({ data: { ownerId: owner2.id, name: 'CMC Clean Studio', slug: 'cmc-clean-studio', description: 'Family laundry, duvet care, and specialist shoe cleaning.', phone: '+251115550202', city: 'Addis Ababa', addressLine: 'CMC Road, beside St. Michael Church', latitude: 9.026, longitude: 38.862, ratingAverage: 4.6, ratingCount: 89, deliveryFee: 55, minimumOrder: 150, deliveryPayout: 45, status: 'ACTIVE' } }),
    prisma.laundryBusiness.create({ data: { ownerId: owner3.id, name: 'Piassa Heritage Laundry', slug: 'piassa-heritage-laundry', description: 'Traditional attention to detail for formal wear, bedding, and delicates.', phone: '+251115550303', city: 'Addis Ababa', addressLine: 'Piassa, near City Hall', latitude: 9.039, longitude: 38.747, ratingAverage: 4.7, ratingCount: 64, deliveryFee: 65, minimumOrder: 180, deliveryPayout: 50, status: 'ACTIVE' } })
  ]);
  await prisma.businessStaff.create({ data: { businessId: shops[0].id, userId: staff.id, title: 'Floor supervisor', canManageOrders: true, canManageServices: true } });
  const allServices = [];
  for (const shop of shops) {
    allServices.push(await Promise.all(SERVICE_TEMPLATES.map(t => prisma.service.create({ data: { ...t, businessId: shop.id } }))));
  }
  await prisma.promotion.createMany({ data: [
    { code: 'FRESH20', title: '20% off your next refresh', description: 'Save up to 150 ETB on orders of 200 ETB or more.', discountPercent: 20, maxDiscount: 150, minOrder: 200, endsAt: new Date(Date.now() + 60 * 86400_000) },
    { code: 'EXPRESS10', title: '10% express care boost', description: 'A lighter price on fast-turnaround care.', discountPercent: 10, maxDiscount: 100, minOrder: 0, businessId: shops[0].id, endsAt: new Date(Date.now() + 45 * 86400_000) }
  ] });
  await prisma.address.create({ data: { userId: customer.id, label: 'Home', line1: 'Bole, near Edna Mall, House 402', city: 'Addis Ababa', latitude: 8.998, longitude: 38.789, contactName: 'Selam Tesfaye', contactPhone: '+251911234567', isDefault: true } });
  await prisma.address.create({ data: { userId: customer.id, label: 'Office', line1: 'Kazanchis, Dembel area, Tower B', city: 'Addis Ababa', latitude: 9.014, longitude: 38.76, contactName: 'Selam Tesfaye', contactPhone: '+251911234567' } });
  await prisma.agentLocation.create({ data: { agentId: agent1.id, latitude: 9.002, longitude: 38.78 } });

  const pending = await makeOrder(customer.id, shops[0].id, [allServices[0][0].id, allServices[0][1].id], 'PENDING', 5, '1001');
  const wash = await makeOrder(customer.id, shops[0].id, [allServices[0][0].id, allServices[0][1].id], 'WASHING', -20, '1002');
  const ready = await makeOrder(customer.id, shops[1].id, [allServices[1][0].id, allServices[1][1].id], 'READY_FOR_DELIVERY', -12, '1003');
  const out = await makeOrder(customer.id, shops[0].id, [allServices[0][0].id, allServices[0][4].id], 'OUT_FOR_DELIVERY', -4, '1004');
  const delivered = await makeOrder(customer.id, shops[0].id, [allServices[0][1].id, allServices[0][3].id], 'DELIVERED', -30, '1005');
  const pickupTaskOrder = await makeOrder(customer.id, shops[0].id, [allServices[0][0].id, allServices[0][1].id], 'PICKUP_ASSIGNED', 2, '1006');

  await prisma.deliveryTask.create({ data: { orderId: pickupTaskOrder.id, agentId: agent1.id, assignedById: owner.id, type: 'PICKUP', status: 'ASSIGNED', earnings: 50 } });
  await prisma.deliveryTask.create({ data: { orderId: out.id, agentId: agent1.id, assignedById: owner.id, type: 'DELIVERY', status: 'IN_PROGRESS', earnings: 50, acceptedAt: new Date(Date.now() - 1800_000) } });
  await prisma.deliveryTask.create({ data: { orderId: delivered.id, agentId: agent1.id, assignedById: owner.id, type: 'DELIVERY', status: 'COMPLETED', earnings: 50, completedAt: new Date(Date.now() - 86400_000) } });
  await prisma.payment.create({ data: { orderId: delivered.id, customerId: customer.id, method: 'CASH_ON_DELIVERY', status: 'PAID', amount: delivered.total, paidAt: delivered.completedAt, confirmedById: agent1.id } });
  await prisma.payment.create({ data: { orderId: out.id, customerId: customer.id, method: 'CASH_ON_DELIVERY', status: 'PENDING', amount: out.total } });
  await prisma.payment.create({ data: { orderId: wash.id, customerId: customer.id, method: 'CASH_ON_DELIVERY', status: 'PENDING', amount: wash.total } });
  await prisma.review.create({ data: { orderId: delivered.id, customerId: customer.id, businessId: shops[0].id, rating: 5, comment: 'Careful pressing and very punctual delivery.' } });
  await prisma.notification.createMany({ data: [
    { userId: customer.id, orderId: wash.id, type: 'WASHING_STARTED', title: 'Washing started', body: `Washing has started for order ${wash.orderNumber}.` },
    { userId: customer.id, orderId: out.id, type: 'OUT_FOR_DELIVERY', title: 'Out for delivery', body: `Your order ${out.orderNumber} is on its way.` }
  ] });
  console.log('Seed complete. Accounts: customer@laundrygo.local, agent@laundrygo.local, owner@laundrygo.local, staff@laundrygo.local, admin@laundrygo.local');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedDatabase().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
}
