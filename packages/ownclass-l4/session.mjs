export function transport(req, trustProxy) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const directTls = Boolean(req.socket?.encrypted);
  const tls = directTls || (trustProxy === true && forwardedProto === 'https');
  if (req.headers.origin && req.headers.origin !== `${tls ? 'https' : 'http'}://${req.headers.host}`) {
    throw new Error('ORIGIN');
  }
  const name = tls ? '__Host-ownclass_v22_sid' : 'ownclass_v22_sid';
  const attrs = '; Path=/; HttpOnly; SameSite=Lax' + (tls ? '; Secure' : '');
  return { tls, name, attrs };
}
