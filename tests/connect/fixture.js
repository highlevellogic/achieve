const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const achieve = require("../../achieve");

const protocol = process.env.ACHIEVE_CONNECT_SCENARIO;
const h2 = protocol === "http2";
const secure = protocol === "https";
const port = Number(process.env.ACHIEVE_CONNECT_PORT);
achieve.setLogging(false);
achieve.setAppPath(path.join(__dirname,"..","request_path","application"));

// Achieve's startup API takes a port. Bind only this fixture to loopback.
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (port) {
    return listen.call(this,port,"127.0.0.1");
};
let server;
try {
    if (secure) {
        server = achieve.slisten({
            httpsPort:port,
            key:fs.readFileSync(path.join(__dirname,"..","logging","test-key.pem")),
            cert:fs.readFileSync(path.join(__dirname,"..","logging","test-cert.pem"))
        });
    } else {
        server = h2 ? achieve.listen2(port) : achieve.listen(port);
    }
} finally {
    net.Server.prototype.listen = listen;
}
assert.ok(server,"listener did not start");
if (!h2) {
    assert.ok(server instanceof (secure ? https.Server : http.Server));
    assert.equal(server.listenerCount("connect"),0);
    server.prependListener("request",request => assert.notEqual(request.method,"CONNECT"));
    server.once("connect",(request,socket) => {
        assert.equal(request.method,"CONNECT");
        assert.equal(request.url,"example.test:443");
        socket.end("HTTP/1.1 403 Forbidden\r\nX-Connect-Handler: application\r\n" +
            "Connection: close\r\nContent-Length: 0\r\n\r\n");
    });
}

server.once("listening",() => process.send({type:"ready",port}));
process.on("message",message => {
    if (message !== "shutdown") return;
    server.close(err => {
        process.send({type:"stopped",error:err?.message});
        process.disconnect();
    });
});
