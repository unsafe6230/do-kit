package main

import (
	"database/sql"

	_ "modernc.org/sqlite"
)

const schema = `
CREATE TABLE IF NOT EXISTS rooms (
	id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
	room_id TEXT NOT NULL,
	role TEXT NOT NULL CHECK(role IN ('editor','viewer')),
	token_hash TEXT NOT NULL UNIQUE,
	PRIMARY KEY (room_id, role)
);
CREATE TABLE IF NOT EXISTS forms (
	room_id TEXT PRIMARY KEY,
	data TEXT NOT NULL,
	finalized_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS uploads (
	id TEXT PRIMARY KEY,
	room_id TEXT NOT NULL,
	name TEXT NOT NULL,
	stored_name TEXT NOT NULL,
	mime TEXT NOT NULL,
	size INTEGER NOT NULL,
	uploaded_by TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uploads_room_created ON uploads(room_id, created_at);`

func openDB(dbPath string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}
