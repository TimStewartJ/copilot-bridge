/** `chain(id, depth, path)`: the bound task, then each ancestor; `path` stops a cycle. */
export const TASK_CHAIN_CTE = `WITH RECURSIVE chain(id, depth, path) AS (
  SELECT id, 0, ',' || id || ',' FROM (SELECT ? AS id)
  UNION ALL
  SELECT p.id, chain.depth + 1, chain.path || p.id || ','
  FROM chain JOIN tasks t ON t.id = chain.id JOIN tasks p ON p.id = t.parentId
  WHERE instr(chain.path, ',' || p.id || ',') = 0
)`;

/** `subtree(id)`: the bound task and everything under it; UNION stops a cycle. */
export const TASK_SUBTREE_CTE = `WITH RECURSIVE subtree(id) AS (
  SELECT id FROM (SELECT ? AS id)
  UNION
  SELECT t.id FROM tasks t JOIN subtree ON t.parentId = subtree.id
)`;
