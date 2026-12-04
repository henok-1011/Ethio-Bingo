-- Daily streak: consecutive play days, permanent tier weeks, missed-day
-- freezes, and one stored wheel result per player per Ethiopian day.
ALTER TABLE "User" ADD COLUMN "streakCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "longestStreak" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "lastStreakDay" TEXT;
ALTER TABLE "User" ADD COLUMN "tierWeeks" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "streakFreezes" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "StreakReward" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "day" TEXT NOT NULL,
    "tierIndex" INTEGER NOT NULL,
    "dayNumber" INTEGER NOT NULL,
    "prize" INTEGER NOT NULL,
    "segmentIndex" INTEGER NOT NULL,
    "tierUp" BOOLEAN NOT NULL DEFAULT false,
    "revealed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StreakReward_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StreakReward_userId_day_key" ON "StreakReward"("userId", "day");
CREATE INDEX "StreakReward_userId_createdAt_idx" ON "StreakReward"("userId", "createdAt");

ALTER TABLE "StreakReward" ADD CONSTRAINT "StreakReward_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
