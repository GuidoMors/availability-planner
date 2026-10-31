CREATE TABLE "WeekCompletion" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "weekStart" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WeekCompletion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WeekCompletion_userId_weekStart_key" ON "WeekCompletion"("userId", "weekStart");

ALTER TABLE "WeekCompletion" ADD CONSTRAINT "WeekCompletion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
