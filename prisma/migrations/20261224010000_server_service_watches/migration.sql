-- The services of a server its owner marked "tell me when it stops": what the last read saw, how many reads in a row
-- found it not running, and whether a stop from the services page rests it. A new, empty table: instant. Its only
-- reference is to its server, so that a deleted server takes its marks along; a release that does not know the table
-- deletes servers as before, and the database removes their marks with them.
CREATE TABLE "server_service_watches" (
    "id" TEXT NOT NULL,
    "serverId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "markedById" TEXT,
    "state" TEXT,
    "exitCode" INTEGER,
    "seenAt" TIMESTAMP(3),
    "downSince" TIMESTAMP(3),
    "downCount" INTEGER NOT NULL DEFAULT 0,
    "resting" BOOLEAN NOT NULL DEFAULT false,
    "restCommandId" TEXT,
    "checkedAt" TIMESTAMP(3),
    "checkError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "server_service_watches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "server_service_watches_serverId_fkey" FOREIGN KEY ("serverId") REFERENCES "servers"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "server_service_watches_serverId_name_key" ON "server_service_watches"("serverId", "name");
