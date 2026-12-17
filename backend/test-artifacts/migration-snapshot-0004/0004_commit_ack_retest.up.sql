CREATE TABLE app.commit_probe_0004 (
    id integer PRIMARY KEY,
    marker text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app.commit_probe_0004 (id, marker)
VALUES (1, 'commit-ack-lost-retest');