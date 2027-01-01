CREATE TABLE "planner_availability_proposals" (
  "id" UUID NOT NULL,
  "conversationId" UUID NOT NULL,
  "inputHash" VARCHAR(64) NOT NULL,
  "instruction" JSONB NOT NULL,
  "preview" JSONB NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "planner_availability_proposals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "planner_availability_proposals_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "ai_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "planner_availability_proposals_conversationId_createdAt_idx" ON "planner_availability_proposals"("conversationId", "createdAt");
