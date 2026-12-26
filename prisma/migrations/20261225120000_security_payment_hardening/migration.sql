-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterEnum
ALTER TYPE "PaymentStatus" ADD VALUE 'REFUND_PROCESSING';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "approvalNote" TEXT,
ADD COLUMN     "approvalReviewedAt" TIMESTAMP(3),
ADD COLUMN     "approvalReviewedById" TEXT,
ADD COLUMN     "approvalStatus" "ApprovalStatus" NOT NULL DEFAULT 'APPROVED',
ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "RefreshToken" ADD COLUMN     "tokenVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ApprovalAuditLog" (
    "id" TEXT NOT NULL,
    "subjectUserId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "businessId" TEXT,
    "action" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ApprovalAuditLog_subjectUserId_createdAt_idx" ON "ApprovalAuditLog"("subjectUserId", "createdAt");

-- CreateIndex
CREATE INDEX "ApprovalAuditLog_businessId_createdAt_idx" ON "ApprovalAuditLog"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "ApprovalAuditLog_createdAt_idx" ON "ApprovalAuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "Order_createdAt_idx" ON "Order"("createdAt");

-- CreateIndex
CREATE INDEX "Payment_status_createdAt_idx" ON "Payment"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_userId_readAt_idx" ON "Notification"("userId", "readAt");


-- PaymentStatus.REFUND_PROCESSING was added above by Prisma diff and is not used inside this migration.

-- Data-preserving cleanup before unique constraint: keep the newest active attempt per order,
-- and mark older active attempts CANCELLED with an audit reason instead of deleting rows.
WITH ranked_active AS (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "orderId" ORDER BY "createdAt" DESC, "id" DESC) AS rn
  FROM "Payment"
  WHERE "status" IN ('PENDING', 'PROCESSING', 'REQUIRES_ACTION')
)
UPDATE "Payment" AS p
SET "status" = 'CANCELLED',
    "failureReason" = COALESCE(p."failureReason", 'Superseded duplicate active attempt cancelled during hardening migration')
FROM ranked_active r
WHERE p."id" = r."id" AND r."rn" > 1;

CREATE UNIQUE INDEX "Payment_one_active_per_order_key"
ON "Payment"("orderId")
WHERE "status" IN ('PENDING', 'PROCESSING', 'REQUIRES_ACTION');

-- Data-preserving active delivery-task deduplication per (orderId, type), keeping furthest-progressed task.
WITH ranked_tasks AS (
  SELECT "id", ROW_NUMBER() OVER (
    PARTITION BY "orderId", "type"
    ORDER BY CASE "status" WHEN 'IN_PROGRESS' THEN 0 WHEN 'ACCEPTED' THEN 1 ELSE 2 END, "createdAt" DESC, "id" DESC
  ) AS rn
  FROM "DeliveryTask"
  WHERE "status" IN ('ASSIGNED', 'ACCEPTED', 'IN_PROGRESS')
)
UPDATE "DeliveryTask" AS t
SET "status" = 'CANCELLED',
    "rejectionReason" = COALESCE(t."rejectionReason", 'Superseded duplicate active task cancelled during hardening migration')
FROM ranked_tasks r
WHERE t."id" = r."id" AND r."rn" > 1;

CREATE UNIQUE INDEX "DeliveryTask_one_active_per_order_type_key"
ON "DeliveryTask"("orderId", "type")
WHERE "status" IN ('ASSIGNED', 'ACCEPTED', 'IN_PROGRESS');

-- Preserve all addresses while ensuring at most one default address per customer.
WITH ranked_defaults AS (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY "createdAt" DESC, "id" DESC) AS rn
  FROM "Address"
  WHERE "isDefault" = true
)
UPDATE "Address" AS a
SET "isDefault" = false
FROM ranked_defaults r
WHERE a."id" = r."id" AND r."rn" > 1;

CREATE UNIQUE INDEX "Address_one_default_per_user_key"
ON "Address"("userId")
WHERE "isDefault" = true;
