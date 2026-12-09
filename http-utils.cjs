/* Shared HTTP helpers for the local service (server.cjs) and the Vercel function. */
const failure = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const json = (res, statusCode, body) => {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};
async function readJson(req, limit = 8192) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > limit) throw failure(413, 'Request too large');
  }
  try { return JSON.parse(text); } catch { throw failure(400, 'Invalid JSON'); }
}
const validId = (type, id) => ['movie', 'series'].includes(type)
  && /^tt\d+(?::\d{1,3}:\d{1,4})?$/.test(id || '')
  && (type !== 'series' || id.split(':').length === 3);
module.exports = { failure, json, readJson, validId };
