# Driving a third-party page (javascript)

**Wildcard CORS on a loopback server.** `Access-Control-Allow-Origin: *`
with private network access lets any website the browser visits post to
127.0.0.1 and spoof the tool. Prevention: check the Origin header, allow the
extension's origin and absent origin only. Detection: a literal `'*'` as the
value of `Access-Control-Allow-Origin` in a server that binds 127.0.0.1.
Tier when hit: HIGH. Security exposure: any website could drive the tool's
writes.
