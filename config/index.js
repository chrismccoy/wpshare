require("./dotenv");

const { loadConfig } = require("./load");

module.exports = loadConfig(process.env);
