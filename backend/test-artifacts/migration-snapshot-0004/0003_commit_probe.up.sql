CREATE TABLE app.commit_probe (
    id integer PRIMARY KEY,
    marker text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO app.commit_probe (id, marker)
VALUES (1, 'commit-ack-lost-test');