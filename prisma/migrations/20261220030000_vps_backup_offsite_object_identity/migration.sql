-- What the object store reported for an uploaded copy, so an unversioned object is recognised without comparing clocks.
ALTER TABLE "vps_backup_records"
    ADD COLUMN "offsiteEtag" TEXT,
    ADD COLUMN "offsiteModifiedAt" TIMESTAMP(3);
