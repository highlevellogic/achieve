const http = require("http");
const https = require("https");
const tls = require("tls");
const http2 = require("http2");
const net = require("net");
const path = require("path");
const {fork} = require("child_process");

const fixture = path.join(__dirname,"fixture.js");
const children = new Set();
let failures = 0;
let nextPort = 19190;

function check(name,condition,detail) {
    console.log((condition ? "PASS" : "FAIL") + " " + name +
        (detail === undefined ? "" : ": " + detail));
    if (!condition) failures++;
}

function waitForMessage(child,type) {
    return new Promise((resolve,reject) => {
        const timeout = setTimeout(function () {
            cleanup();
            reject(new Error("timeout waiting for " + type));
        },5000);
        function cleanup() {
            clearTimeout(timeout);
            child.off("message",onMessage);
            child.off("exit",onExit);
        }
        function onMessage(message) {
            if (!message || message.type !== type) return;
            cleanup();
            resolve(message);
        }
        function onExit(code) {
            cleanup();
            reject(new Error("fixture exited before " + type + " with " + code));
        }
        child.on("message",onMessage);
        child.once("exit",onExit);
    });
}

async function startFixture(scenario) {
    const port = nextPort++;
    const child = fork(fixture,[],{
        cwd:path.join(__dirname,"..",".."),
        env:Object.assign({},process.env,{
            ACHIEVE_CONNECT_SCENARIO:scenario,
            ACHIEVE_CONNECT_PORT:String(port)
        }),
        execArgv:["--pending-deprecation"],
        silent:true
    });
    children.add(child);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data",data => stderr += data);
    const ready = await waitForMessage(child,"ready");
    return {
        child:child,
        port:ready.port,
        scenario:scenario,
        stderr:function () {return stderr;}
    };
}

async function stopFixture(testCase) {
    const stopped = waitForMessage(testCase.child,"stopped");
    testCase.child.send("shutdown");
    const result = await stopped;
    check("shutdown " + testCase.scenario,!result.error,result.error);
    await new Promise(resolve => testCase.child.once("exit",resolve));
    children.delete(testCase.child);
}

function rawConnect(port,secure) {
    return new Promise((resolve,reject) => {
        const options = {port,host:"127.0.0.1"};
        const socket = secure ? tls.connect({...options,rejectUnauthorized:false}) : net.connect(options);
        let raw = "";
        socket.setEncoding("utf8");
        socket.setTimeout(5000,() => socket.destroy(new Error("CONNECT timeout")));
        socket.once(secure ? "secureConnect" : "connect",() =>
            socket.write("CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n"));
        socket.on("data",chunk => raw += chunk);
        socket.once("error",reject);
        socket.once("end",() => resolve(raw));
    });
}

function ordinaryRequest(port,secure) {
    return new Promise((resolve,reject) => {
        const transport = secure ? https : http;
        const request = transport.get({
            port,host:"127.0.0.1",path:"/servlets/hello.jss?x=world",
            agent:false,rejectUnauthorized:false
        },response => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data",chunk => body += chunk);
            response.once("error",reject);
            response.once("end",() => resolve({status:response.statusCode,body}));
        });
        request.setTimeout(5000,() => request.destroy(new Error("GET timeout")));
        request.once("error",reject);
    });
}

function http2Connect(port) {
    return new Promise((resolve,reject) => {
        const client = http2.connect("http://127.0.0.1:" + port);
        const request = client.request({
            ":method":"CONNECT",
            ":authority":"example.com:443"
        });
        let status;
        const chunks = [];
        client.once("error",reject);
        request.on("response",headers => status = headers[":status"]);
        request.on("data",chunk => chunks.push(chunk));
        request.on("error",reject);
        request.on("end",function () {
            client.close();
            resolve({status:status,body:Buffer.concat(chunks).toString()});
        });
        request.end();
    });
}

(async function () {
    try {
        for (const protocol of ["http","https"]) {
            const fixture = await startFixture(protocol);
            const secure = protocol === "https";
            for (const phase of ["before","after"]) {
                const ordinary = await ordinaryRequest(fixture.port,secure);
                check(protocol + " servlet " + phase + " CONNECT",
                    ordinary.status === 200 && ordinary.body === "hello world",JSON.stringify(ordinary));
                if (phase === "before") {
                    const reply = await rawConnect(fixture.port,secure);
                    check(protocol + " CONNECT reaches only the application listener",
                        reply === "HTTP/1.1 403 Forbidden\r\nX-Connect-Handler: application\r\n" +
                            "Connection: close\r\nContent-Length: 0\r\n\r\n",JSON.stringify(reply));
                    const unhandled = await rawConnect(fixture.port,secure);
                    check(protocol + " CONNECT without a listener closes without an Achieve response",unhandled === "",JSON.stringify(unhandled));
                }
            }
            await stopFixture(fixture);
        }

        const h2 = await startFixture("http2");
        const h2Result = await http2Connect(h2.port);
        check("HTTP/2 CONNECT behavior unchanged",
            h2Result.status === 405 && h2Result.body === "",
            h2Result.status + " " + JSON.stringify(h2Result.body));
        await stopFixture(h2);
        check("HTTP/2 check has no deprecation warning",
            !/DEP0169|DEP0170/.test(h2.stderr()),h2.stderr());
    } finally {
        for (const child of children) child.kill();
    }

    if (failures) {
        console.error(failures + " CONNECT verification failure(s).");
        process.exitCode = 1;
    } else {
        console.log("All CONNECT checks passed.");
    }
})().catch(function (err) {
    console.error(err.stack || err);
    for (const child of children) child.kill();
    process.exitCode = 1;
});
