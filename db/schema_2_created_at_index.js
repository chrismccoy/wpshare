exports.up = async (knex) => {
  await knex.schema.alterTable("packages", (t) => {
    t.index("created_at");
  });
};

exports.down = async (knex) => {
  await knex.schema.alterTable("packages", (t) => {
    t.dropIndex("created_at");
  });
};
