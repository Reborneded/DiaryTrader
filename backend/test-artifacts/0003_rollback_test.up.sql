CREATE TABLE app.rollback_probe (
    id integer PRIMARY KEY
);

INSERT INTO app.rollback_probe (id)
VALUES (1);

SELECT * FROM app.rollback_test_table_that_does_not_exist;