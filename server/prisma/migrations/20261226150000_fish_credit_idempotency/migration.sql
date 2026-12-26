-- Fish credit idempotency: one row per accepted credit request key.

CREATE TABLE "FishCreditRequest" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "requestId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "response" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FishCreditRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FishCreditRequest_userId_requestId_key" ON "FishCreditRequest"("userId", "requestId");

CREATE INDEX "FishCreditRequest_createdAt_idx" ON "FishCreditRequest"("createdAt");

ALTER TABLE "FishCreditRequest" ADD CONSTRAINT "FishCreditRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
