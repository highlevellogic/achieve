const assert=require("node:assert");
const childProcess=require("node:child_process");
const fs=require("node:fs");
const http=require("node:http");
const os=require("node:os");
const path=require("node:path");

const port=19470;
const warning="WARNING: POST request has no Content-Type; Achieve is treating the input as application/x-www-form-urlencoded.";

function request(headers,body) {
    return new Promise(function (resolve,reject) {
        const req=http.request({
            host:"127.0.0.1",
            port:port,
            path:"/servlets/echo.jss",
            method:"POST",
            headers:headers
        },function (res) {
            const chunks=[];
            res.on("data",chunk => chunks.push(chunk));
            res.on("end",function () {
                resolve({status:res.statusCode,body:Buffer.concat(chunks).toString("utf8")});
            });
        });
        req.on("error",reject);
        req.end(body);
    });
}

function waitForReady(child) {
    return new Promise(function (resolve,reject) {
        child.on("message",function (message) {
            if (message.event === "ready") resolve();
        });
        child.once("exit",code => reject(new Error("Fixture exited before readiness: "+code)));
    });
}

function stop(child) {
    return new Promise(function (resolve,reject) {
        if (child.exitCode !== null) return child.exitCode === 0 ? resolve() : reject(new Error("Fixture exit: "+child.exitCode));
        const timer=setTimeout(() => { child.kill(); },5000);
        child.once("close",(code,signal) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error("Fixture exit: "+(signal || code))); });
        child.send({command:"stop"});
    });
}

(async function () {
    const temporaryPath=fs.mkdtempSync(path.join(os.tmpdir(),"achieve-post-content-type-"));
    const child=childProcess.fork(path.join(__dirname,"fixture.js"),[],{
        silent:true,
        env:Object.assign({},process.env,{
            ACHIEVE_POST_CONTENT_TYPE_PORT:String(port),
            ACHIEVE_POST_CONTENT_TYPE_LOG_PATH:temporaryPath
        })
    });
    let stdout="";
    let stderr="";
    child.stdout.on("data",data => stdout+=data);
    child.stderr.on("data",data => stderr+=data);

    try {
        await waitForReady(child);

        let response=await request({},"x=legacy&value=one%20two");
        assert.strictEqual(response.status,200);
        assert.deepStrictEqual(JSON.parse(response.body),{x:"legacy",value:"one two"});

        response=await request({"Content-Type":"application/x-www-form-urlencoded"},"x=form");
        assert.strictEqual(response.status,200);
        assert.deepStrictEqual(JSON.parse(response.body),{x:"form"});

        response=await request({"Content-Type":"application/json"},JSON.stringify({x:"json"}));
        assert.strictEqual(response.status,200);
        assert.deepStrictEqual(JSON.parse(response.body),{x:"json"});
        // Natural process exit waits for queued asynchronous file writes.
        await stop(child);
        const serverDir=path.join(temporaryPath,"server");
        const log=fs.readFileSync(path.join(serverDir,fs.readdirSync(serverDir)[0]),"utf8");
        assert.strictEqual(log.split(warning).length-1,1,"Missing Content-Type warning was not logged exactly once.");
        assert(!stdout.includes(warning),"Production warning was written to stdout.");
        assert.strictEqual(stderr,"","Unexpected fixture stderr output.");

        console.log("All POST Content-Type warning verification tests passed.");
    } finally {
        try { await stop(child); } finally { fs.rmSync(temporaryPath,{recursive:true,force:true}); }
    }
}()).catch(function (err) {
    console.error(err);
    process.exitCode=1;
});
