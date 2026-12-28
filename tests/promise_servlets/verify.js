const assert=require("node:assert");
const http=require("node:http");
const https=require("node:https");
const http2=require("node:http2");
const path=require("node:path");
const {fork}=require("node:child_process");

const ownedHeadersReject="/servlets/promise.jss.cjs?kind=owned-headers-reject";
const protocols=["http","https","http2","http2s"];
const ports={http:24830,https:24831,http2:24832,http2s:24833};

function waitForMessage(child,event) {
    return new Promise(function (resolve,reject) {
        const timer=setTimeout(function () { cleanup(); reject(new Error("Timed out waiting for "+event)); },5000);
        function cleanup() { clearTimeout(timer); child.off("message",receive); child.off("exit",exit); }
        function receive(message) {
            if (!message || message.event !== event) return;
            cleanup();
            resolve(message);
        }
        function exit(code) { cleanup(); reject(new Error("Fixture exited before "+event+": "+code)); }
        child.on("message",receive);
        child.once("exit",exit);
    });
}

function httpRequest(protocol,method,target,agent) {
    return new Promise(function (resolve,reject) {
        const transport=protocol === "https" ? https : http;
        let settled=false;
        function finish(value) { if (!settled) { settled=true; resolve(value); } }
        const request=transport.request({
            host:"127.0.0.1",port:ports[protocol],method:method,path:target,rejectUnauthorized:false,agent
        },function (response) {
            const chunks=[];
            const socket=response.socket;
            response.on("data",chunk => chunks.push(chunk));
            response.on("end",function () {
                finish({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString("utf8"),aborted:false,socket});
            });
            response.on("aborted",function () {
                finish({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString("utf8"),aborted:true});
            });
        });
        request.setTimeout(5000,function () { request.destroy(new Error("request timeout")); });
        request.on("error",function (error) { if (!settled) reject(error); });
        request.end();
    });
}

function http2Request(protocol,method,target,session) {
    return new Promise(function (resolve,reject) {
        const secure=protocol === "http2s";
        const client=session || http2.connect((secure ? "https" : "http")+"://127.0.0.1:"+ports[protocol],{
            rejectUnauthorized:false
        });
        const stream=client.request({":method":method,":path":target});
        const chunks=[];
        let status,responseHeaders;
        let settled=false;
        function finish(value) {
            if (settled) return;
            settled=true;
            if (!session) client.close();
            resolve(value);
        }
        client.on("error",reject);
        stream.on("response",headers => { status=headers[":status"]; responseHeaders=headers; });
        stream.on("data",chunk => chunks.push(chunk));
        function complete(error) {
            const body=Buffer.concat(chunks);
            const length=responseHeaders?.["content-length"];
            const incomplete=method !== "HEAD" && length !== undefined && body.length !== Number(length);
            // A NO_ERROR reset before END_STREAM can surface as end or ERR_HTTP2_STREAM_ABORTED.
            // Only the owned rejection deliberately sends a prefix of its declared 100 bytes.
            const owned=method === "GET" && target === ownedHeadersReject;
            const truncated=owned && status === 200 && length === "100" && body.length < Number(length) &&
                stream.rstCode === http2.constants.NGHTTP2_NO_ERROR;
            if (error && !(truncated && error.code === "ERR_HTTP2_STREAM_ABORTED")) {
                if (!settled) { client.destroy(); reject(error); }
                return;
            }
            const aborted=owned ? truncated : stream.rstCode !== 0 || incomplete;
            finish({status,headers:responseHeaders,body:body.toString("utf8"),aborted});
        }
        stream.on("end",() => complete());
        stream.on("aborted",() => complete(new Error("Unexpected HTTP/2 stream abort: "+target)));
        stream.on("error",complete);
        stream.setTimeout(5000,()=> { client.destroy(); if (!settled) reject(new Error("HTTP/2 request timeout")); });
        stream.end();
    });
}

function request(protocol,method,target) {
    return protocol.startsWith("http2")
        ? http2Request(protocol,method,target)
        : httpRequest(protocol,method,target);
}

async function expect(protocol,method,target,status,body) {
    const response=await request(protocol,method,target);
    assert.strictEqual(response.status,status,protocol+" "+method+" "+target+" status");
    assert.strictEqual(response.body,body,protocol+" "+method+" "+target+" body");
    return response;
}

function checkApplicationError(response,marker,filename) {
    assert.strictEqual(response.status,500);
    assert(response.body.includes(marker),response.body);
    assert(new RegExp(RegExp.escape(filename)+":\\d+:\\d+$").test(response.body),response.body);
    assert(!response.body.includes("?achieve-mtime="),response.body);
    assert(!response.body.includes("C:\\projects"),response.body);
}

async function abortPendingRequest() {
    await new Promise(function (resolve) {
        const request=http.get({host:"127.0.0.1",port:ports.http,path:"/servlets/promise.jss.cjs?kind=pending"});
        request.on("response",response => response.resume());
        request.on("error",function () {});
        setTimeout(function () { request.destroy(); resolve(); },10);
    });
    await new Promise(resolve => setTimeout(resolve,100));
}

async function runProtocol(protocol) {
    const child=fork(path.join(__dirname,"fixture.js"),[],{
        silent:true,
        env:Object.assign({},process.env,{
            ACHIEVE_PROMISE_PROTOCOL:protocol,
            ACHIEVE_PROMISE_PORT:String(ports[protocol])
        })
    });
    let output="";
    child.stdout.on("data",chunk => output+=chunk);
    child.stderr.on("data",chunk => output+=chunk);
    try {
        await waitForMessage(child,"ready");

        await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=string",200,"hello");
        await expect(protocol,"GET","/servlets/promise.jss.mjs?kind=string",200,"hello");
        await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=undefined",204,"");
        await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=null",204,"");
        await expect(protocol,"GET","/servlets/promise.jss.mjs?kind=undefined",204,"");
        await expect(protocol,"GET","/servlets/promise.jss.mjs?kind=null",204,"");

        let response=await request(protocol,"GET","/servlets/promise.jss.cjs?kind=reject-after-await");
        checkApplicationError(response,"CJS_ASYNC_AFTER_AWAIT_MARKER","servlets/promise.jss.cjs");
        response=await request(protocol,"GET","/servlets/promise.jss.mjs?kind=reject-after-await");
        checkApplicationError(response,"ESM_ASYNC_AFTER_AWAIT_MARKER","servlets/promise.jss.mjs");
        await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=allow-async",201,"application owned");
        response=await request(protocol,"GET","/servlets/synchronous.jss.cjs?kind=allow-throw");
        checkApplicationError(response,"ALLOW_ASYNC_SYNC_THROW_MARKER","servlets/synchronous.jss.cjs");
        response=await request(protocol,"GET","/servlets/synchronous.jss.cjs?kind=auto-throw");
        checkApplicationError(response,"AUTO_END_SYNC_THROW_MARKER","servlets/synchronous.jss.cjs");
        await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=allow-owned",202,"synchronous application owned");
        await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=allow-ended-throw",203,"synchronous already ended");
        await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=allow-timer",203,"detached timer owned");
        await expect(protocol,"GET","/health.txt",200,"healthy\n");

        const owned="/servlets/promise.jss.cjs?kind=";
        response=await request(protocol,"GET",owned+"owned-reject");
        checkApplicationError(response,"OWNED_FAILURE_owned-reject","servlets/promise.jss.cjs");
        response=await request(protocol,"GET","/servlets/synchronous.jss.cjs?kind=owned-thenable");
        checkApplicationError(response,"OWNED_THENABLE_FAILURE","servlets/synchronous.jss.cjs");
        response=await request(protocol,"GET",ownedHeadersReject);
        assert.strictEqual(response.status,200);
        assert.strictEqual(response.body,"prefix");
        assert(response.aborted,"owned rejection must terminate incomplete response");
        const h2=protocol.startsWith("http2");
        const connection=h2
            ? http2.connect((protocol==="http2s"?"https":"http")+"://127.0.0.1:"+ports[protocol],{rejectUnauthorized:false})
            : new (protocol==="https"?https.Agent:http.Agent)({keepAlive:true,maxSockets:1,rejectUnauthorized:false});
        try {
            const send=target=>h2?http2Request(protocol,"GET",target,connection):httpRequest(protocol,"GET",target,connection);
            const ended=await send(owned+"owned-ended-reject");
            assert.strictEqual(ended.status,200);
            assert.strictEqual(ended.body,"already ended");
            assert(!ended.aborted);
            await new Promise(resolve=>setTimeout(resolve,150));
            const health=await send("/health.txt");
            assert.strictEqual(health.status,200);
            assert.strictEqual(health.body,"healthy\n");
            if (!h2) assert.strictEqual(health.socket,ended.socket,"connection must remain reusable");
        } finally {
            connection.destroy();
        }
        for (const marker of ["owned-reject","owned-headers-reject","owned-ended-reject"]) {
            assert(output.includes("OWNED_FAILURE_"+marker),protocol+" missing rejection diagnostic "+marker);
        }
        assert(output.includes("OWNED_THENABLE_FAILURE"),protocol+" missing thenable diagnostic");
        console.log("PASS "+protocol+" application-owned rejection lifecycle");

        if (protocol === "http") {
            await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=buffer",200,"buffer hello");
            response=await request(protocol,"GET","/servlets/promise.jss.cjs?kind=reject-immediate");
            checkApplicationError(response,"CJS_ASYNC_MARKER","servlets/promise.jss.cjs");

            await expect(protocol,"GET","/servlets/promise.jss.mjs?kind=buffer",200,"buffer hello");
            response=await request(protocol,"GET","/servlets/promise.jss.mjs?kind=reject-immediate");
            checkApplicationError(response,"ESM_ASYNC_MARKER","servlets/promise.jss.mjs");

            await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=string",200,"sync hello");
            await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=buffer",200,"sync buffer");
            response=await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=undefined",204,"");
            assert.strictEqual(response.headers["content-length"],undefined);
            await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=null",204,"");
            await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=no-return",204,"");
            await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=return",204,"");
            await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=missing-property",204,"");
            response=await request(protocol,"GET","/servlets/synchronous.jss.cjs?kind=throw");
            checkApplicationError(response,"SYNC_MARKER","servlets/synchronous.jss.cjs");

            await expect(protocol,"GET","/servlets/thenable.jss.cjs",200,"thenable hello");
            await expect(protocol,"PATCH","/anything",200,"registered promise");

            let started=Date.now();
            await expect(protocol,"HEAD","/servlets/promise.jss.cjs?kind=head-delay",200,"");
            assert(Date.now()-started >= 45,"HEAD completed before its Promise settled");
            started=Date.now();
            await expect(protocol,"HEAD","/servlets/promise.jss.cjs?kind=undefined",204,"");
            started=Date.now();
            response=await request(protocol,"HEAD","/servlets/promise.jss.cjs?kind=head-reject");
            assert.strictEqual(response.status,500);
            assert.strictEqual(response.body,"");
            assert(Date.now()-started >= 45,"rejected HEAD completed before its Promise settled");

            response=await request(protocol,"GET","/servlets/promise.jss.cjs?kind=headers-reject");
            assert.strictEqual(response.status,200);
            assert.strictEqual(response.body,"prefix");
            assert(response.aborted,"response was not terminated after rejection with headers sent");
            try {
                response=await request(protocol,"GET","/servlets/synchronous.jss.cjs?kind=allow-headers-throw");
                assert.strictEqual(response.status,200);
                assert.strictEqual(response.body,"synchronous prefix");
                assert(response.aborted,"allowAsync response was not terminated after a synchronous throw with headers sent");
            } catch (err) {
                assert.strictEqual(err.code,"ECONNRESET","unexpected allowAsync headers-sent failure: "+err);
            }
            await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=allow-rejection",202,"application caught rejection");
            await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=ended-rejection",200,"already ended");
            await abortPendingRequest();
            await expect(protocol,"GET","/health.txt",200,"healthy\n");
        }

        child.send("state");
        const state=await waitForMessage(child,"state");
        assert.deepStrictEqual(state.unhandled,[],protocol+" had an unhandled process error");
        assert(!output.includes("ERR_INVALID_ARG_TYPE"),protocol+" wrote a Promise as response content");
        assert(output.includes("ALLOW_ASYNC_SYNC_THROW_MARKER"),protocol+" did not report allowAsync synchronous throw");
        assert(output.includes("ALLOW_ASYNC_ENDED_THROW_MARKER"),protocol+" did not report allowAsync throw after response completion");
        if (protocol === "http") {
            assert(output.includes("ALLOW_ASYNC_HEADERS_THROW_MARKER"),"HTTP did not report allowAsync throw after headers");
        }
        assert(output.includes("INFO: Return from /servlets/promise.jss.cjs is undefined."),protocol+" missing undefined development INFO");
        assert(output.includes("INFO: Return from /servlets/promise.jss.cjs is null."),protocol+" missing null development INFO");
        return output;
    } finally {
        if (child.exitCode === null) {
            const exited=new Promise(resolve => child.once("exit",resolve));
            child.send("stop");
            await exited;
        }
    }
}

async function verifyProductionLogging(protocol) {
    const child=fork(path.join(__dirname,"fixture.js"),[],{
        silent:true,
        env:Object.assign({},process.env,{
            ACHIEVE_PROMISE_PROTOCOL:protocol,
            ACHIEVE_PROMISE_PORT:String(ports[protocol]),
            ACHIEVE_PROMISE_MODE:"production"
        })
    });
    let output="";
    child.stdout.on("data",chunk => output+=chunk);
    child.stderr.on("data",chunk => output+=chunk);
    try {
        await waitForMessage(child,"ready");
        await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=undefined",204,"");
        await expect(protocol,"GET","/servlets/promise.jss.cjs?kind=null",204,"");
        assert(!output.includes("INFO: Return from "),"production emitted empty-return development INFO");
        const owned="/servlets/promise.jss.cjs?kind=";
        await expect(protocol,"GET",owned+"owned-reject",500,"Internal Server Error");
        await expect(protocol,"GET","/servlets/synchronous.jss.cjs?kind=owned-thenable",500,"Internal Server Error");
        await expect(protocol,"HEAD",owned+"head-reject",500,"");
        const incomplete=await request(protocol,"GET",ownedHeadersReject);
        assert.strictEqual(incomplete.status,200);
        assert.strictEqual(incomplete.body,"prefix");
        assert(incomplete.aborted);
        const h2=protocol.startsWith("http2");
        const connection=h2
            ? http2.connect((protocol==="http2s"?"https":"http")+"://127.0.0.1:"+ports[protocol],{rejectUnauthorized:false})
            : new (protocol==="https"?https.Agent:http.Agent)({keepAlive:true,maxSockets:1,rejectUnauthorized:false});
        try {
            const send=target=>h2?http2Request(protocol,"GET",target,connection):httpRequest(protocol,"GET",target,connection);
            const ended=await send(owned+"owned-ended-reject");
            assert.strictEqual(ended.status,200);
            assert.strictEqual(ended.body,"already ended");
            assert(!ended.aborted);
            await new Promise(resolve=>setTimeout(resolve,150));
            const health=await send("/health.txt");
            assert.strictEqual(health.status,200);
            assert.strictEqual(health.body,"healthy\n");
            if (!h2) assert.strictEqual(health.socket,ended.socket);
        } finally {
            connection.destroy();
        }
        child.send("state");
        const state=await waitForMessage(child,"state");
        assert.deepStrictEqual(state.unhandled,[]);
        console.log("PASS "+protocol+" production managed rejection lifecycle");
    } finally {
        if (child.exitCode === null) {
            const exited=new Promise(resolve => child.once("exit",resolve));
            child.send("stop");
            await exited;
        }
    }
}

(async function () {
    for (const protocol of protocols) await runProtocol(protocol);
    for (const protocol of protocols) await verifyProductionLogging(protocol);
    console.log("PASS managed Promise servlet verification (HTTP, HTTPS, h2c, secure HTTP/2)");
})().catch(function (error) {
    console.error(error.stack || error);
    process.exitCode=1;
});
