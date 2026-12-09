
AVAILABILITY PLANNER
In the folder server or the main folder (try both):
npm run deploy -w server
npx wrangler d1 migrations apply availability-planner --remote


COMMONTIME
in the main folder:
npm run build
npx wrangler deploy --name commontime --assets dist --compatibility-date 2025-09-01