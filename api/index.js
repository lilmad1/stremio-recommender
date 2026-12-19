import { createAppHandler } from "../src/addon/router.js";

const handler = createAppHandler();

export default function vercelHandler(req, res) {
  return handler(req, res);
}
