-- Accounts now live in Voedgoem. "accountId" is the Voedgoem user id; schedules stay tied to "id".
ALTER TABLE "User" ADD COLUMN "accountId" TEXT;
CREATE UNIQUE INDEX "User_accountId_key" ON "User"("accountId");
