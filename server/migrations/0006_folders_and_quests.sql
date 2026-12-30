-- Folders for groups, made by admins. Groups of an Urchin quest go into the folder 'urchin' by themselves.
CREATE TABLE "GroupFolder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "GroupFolder" ("id", "name", "createdAt") VALUES ('urchin', 'Urchin', '2026-12-30T00:00:00.000+00:00');

ALTER TABLE "PlannerGroup" ADD COLUMN "folderId" TEXT REFERENCES "GroupFolder" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- The group in Urchin this group belongs to, and the address of its page there.
ALTER TABLE "PlannerGroup" ADD COLUMN "questId" TEXT;
ALTER TABLE "PlannerGroup" ADD COLUMN "questLink" TEXT;
CREATE UNIQUE INDEX "PlannerGroup_questId_key" ON "PlannerGroup"("questId");
CREATE INDEX "PlannerGroup_folderId_idx" ON "PlannerGroup"("folderId");

-- Reading a week needs only the hours somebody can, not all 672 rows.
CREATE INDEX "StandardSlot_available_idx" ON "StandardSlot"("userId", "day", "slot") WHERE "available" = 1;
