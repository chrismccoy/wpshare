const fs = require("fs");
const path = require("path");
const { DB_PATH } = require("./config/db");

const buildKnexConfig = () => {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  return {
    client: "sqlite3",
    connection: {
      filename: DB_PATH,
    },
    useNullAsDefault: true,
    migrations: {
      directory: path.join(__dirname, "db"),
    },
    pool: {
      min: 1,
      max: 1,
      afterCreate(conn, done) {
        const pragmas = [
          "PRAGMA journal_mode = WAL",
          "PRAGMA synchronous = NORMAL",
          "PRAGMA foreign_keys = ON",
        ];
        const runNext = (index) => {
          if (index === pragmas.length) return done(null, conn);
          conn.run(pragmas[index], (err) =>
            err ? done(err, conn) : runNext(index + 1),
          );
        };
        runNext(0);
      },
    },
  };
};

module.exports = buildKnexConfig;
