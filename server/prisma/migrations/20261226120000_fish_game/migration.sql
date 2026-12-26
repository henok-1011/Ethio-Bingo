-- Fish game integration: shared credit bucket, Fish ledger and live tables.

ALTER TABLE "User" ADD COLUMN "fishPoints" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "FishTransaction" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FishTransaction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FishTransaction_userId_createdAt_idx" ON "FishTransaction"("userId", "createdAt");

ALTER TABLE "FishTransaction" ADD CONSTRAINT "FishTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "FishLiveTable" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "seats" TEXT NOT NULL,

    CONSTRAINT "FishLiveTable_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FishLiveTable_code_key" ON "FishLiveTable"("code");
