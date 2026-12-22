-- A recycled file or folder can step aside for a new one of the same name: its bytes move to a hidden name beside
-- it and its rows follow. This column keeps the name it had, on the row of the object that moved. Expand-only:
-- no existing row has moved aside, so every row starts without it.
ALTER TABLE "file_entries" ADD COLUMN "recycledFromName" TEXT;
