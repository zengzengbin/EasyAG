const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function sessionCsrfToken(value) {
  const token = String(value || '').trim();
  return token.length >= 16 && token.length <= 200 && /^[A-Za-z0-9_.-]+$/.test(token) ? token : null;
}
module.exports = { GUID, sessionCsrfToken };
