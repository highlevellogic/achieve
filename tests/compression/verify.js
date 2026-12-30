const childProcess = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const http2 = require("node:http2");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

let failures = 0;
let skips = 0;
let applicationPath;
let fixture;
let messages = [];
let consoleOutput = [];
let consoleErrors = [];
let transport = "http";
const testCertificate = fs.readFileSync(path.join(__dirname,"../logging/test-cert.pem"));

function check(name,condition,detail) {
    console.log((condition ? "PASS" : "FAIL") + " " + name +
        (detail === undefined ? "" : ": " + detail));
    if (!condition) failures++;
}

function skip(name,detail) {
    skips++;
    console.log("SKIP " + name + (detail === undefined ? "" : ": " + detail));
}

function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve,milliseconds));
}

function request(port,resource,encoding,headers={},method="GET") {
    return new Promise((resolve,reject) => {
        let requestHeaders=Object.assign({},headers);
        if (encoding !== undefined) requestHeaders["Accept-Encoding"]=encoding;
        if (transport === "h2c" || transport === "h2s") {
            const client=http2.connect((transport === "h2s" ? "https" : "http")+"://localhost:"+port,
                transport === "h2s" ? {ca:testCertificate} : {});
            let responseHeaders, chunks=[];
            const req=client.request({":method":method,":path":resource,
                ...Object.fromEntries(Object.entries(requestHeaders).map(([k,v])=>[k.toLowerCase(),v]))});
            function fail(err) { client.destroy(); reject(err); }
            client.on("error",fail);
            req.on("error",fail);
            req.setTimeout(5000,()=>fail(new Error("Compression request timed out")));
            req.on("response",h=>responseHeaders=h);
            req.on("data",chunk=>chunks.push(chunk));
            req.on("end",()=>{client.close();resolve({status:responseHeaders[":status"],headers:responseHeaders,body:Buffer.concat(chunks)});});
            req.end();
            return;
        }
        let req = (transport === "https" ? https : http).request({
            ca:testCertificate,
            port:port,
            path:resource,
            method:method,
            headers:requestHeaders
        },res => {
            let chunks=[];
            res.on("data",chunk => chunks.push(chunk));
            res.on("error",reject);
            res.on("end",() => resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));
        });
        req.setTimeout(5000,()=>req.destroy(new Error("Compression request timed out")));
        req.on("error",reject);
        req.end();
    });
}

function waitForMessage(predicate,description,timeout=5000) {
    return new Promise((resolve,reject) => {
        let existing=messages.findIndex(predicate);
        if (existing !== -1) return resolve(messages.splice(existing,1)[0]);
        let timer=setTimeout(function () {
            fixture.off("message",listener);
            reject(new Error("Timed out waiting for " + description));
        },timeout);
        function listener(message) {
            if (!predicate(message)) return;
            clearTimeout(timer);
            fixture.off("message",listener);
            let index=messages.indexOf(message);
            if (index !== -1) messages.splice(index,1);
            resolve(message);
        }
        fixture.on("message",listener);
    });
}

async function command(command) {
    fixture.send({command:command});
    await waitForMessage(message => message.event === "ack" && message.command === command,command + " acknowledgement");
}

async function state() {
    fixture.send({command:"state"});
    return (await waitForMessage(message => message.event === "state","fixture state")).starts;
}

function setCurrent(artifactPath) {
    let future=new Date(Date.now()+2000);
    fs.utimesSync(artifactPath,future,future);
}

function setStale(sourcePath,artifactPath) {
    fs.utimesSync(artifactPath,new Date(Date.now()-4000),new Date(Date.now()-4000));
    fs.utimesSync(sourcePath,new Date(),new Date());
}

function tempFiles(directory) {
    if (!fs.existsSync(directory)) return [];
    let result=[];
    for (let entry of fs.readdirSync(directory,{withFileTypes:true})) {
        let entryPath=path.join(directory,entry.name);
        if (entry.isDirectory()) result.push(...tempFiles(entryPath));
        else if (entry.name.includes(".tmp-")) result.push(entryPath);
    }
    return result;
}

function unlinkIfExists(target) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
}

async function startFixture(port=19032,zstd=false,legacy=true) {
    fixture=childProcess.fork(path.join(__dirname,"fixture.js"),[],{
        cwd:path.join(__dirname,"..",".."),
        env:Object.assign({},process.env,{
            ACHIEVE_COMPRESSION_PORT:String(port),
            ACHIEVE_COMPRESSION_PROTOCOL:transport,
            ACHIEVE_COMPRESSION_ZSTD:String(zstd),
            ACHIEVE_COMPRESSION_LEGACY:String(legacy),
            ACHIEVE_COMPRESSION_APP:applicationPath,
            ACHIEVE_COMPRESSION_LOG_PATH:path.join(applicationPath,"logs")
        }),
        silent:true
    });
    const queue=messages, output=consoleOutput, errors=consoleErrors;
    fixture.on("message",message => queue.push(message));
    fixture.stdout.on("data",data => {
        output.push(String(data));
        process.stdout.write(data);
    });
    fixture.stderr.on("data",data => {
        errors.push(String(data));
        process.stderr.write(data);
    });
    await waitForMessage(message => message.event === "ready","fixture readiness");
    return port;
}

async function stopFixture() {
    if (!fixture || fixture.exitCode !== null) return;
    await new Promise(resolve => {
        let timer=setTimeout(function () { fixture.kill(); },5000);
        fixture.once("exit",function () { clearTimeout(timer); resolve(); });
        fixture.send({command:"stop"});
    });
}

async function waitForRename(artifactPath,error,description) {
    await waitForMessage(message => message.event === "rename" && message.path === artifactPath && message.error === error,description);
}

// Independent workers share the same application and cache. Hold each private
// pipeline until all workers have opened their own temporary output.
async function verifySharedPublication(port,artifactPath,expected,coding="gzip") {
    const first=fixture;
    const firstMessages=messages;
    const firstOutput=consoleOutput;
    const firstErrors=consoleErrors;
    let second, secondMessages, secondOutput, secondErrors;
    function select(child,queue,output,errors) {
        fixture=child; messages=queue; consoleOutput=output; consoleErrors=errors;
    }
    try {
        await command("hold");
        messages=[]; consoleOutput=[]; consoleErrors=[];
        try { await startFixture(port+1,coding === "zstd"); } finally {
            if (fixture !== first) {
                second=fixture; secondMessages=messages; secondOutput=consoleOutput; secondErrors=consoleErrors;
            }
        }
        await command("hold");
        const responses=await Promise.all([request(port,"/static/resource.txt",coding),request(port+1,"/static/resource.txt",coding)]);
        check("shared-cache cold responses are exact identity",responses.every(r=>r.status === 200 && !r.headers["content-encoding"] && r.body.equals(expected)));
        for (const [child,queue,output,errors] of [[first,firstMessages,firstOutput,firstErrors],[second,secondMessages,secondOutput,secondErrors]]) {
            select(child,queue,output,errors);
            await waitForMessage(m=>m.event === "pipeline-start" && m.encoding === coding,"shared-cache pipeline start");
        }
        const cache=path.dirname(artifactPath);
        const deadline=Date.now()+5000;
        while (tempFiles(cache).length !== 2 && Date.now()<deadline) await delay(10);
        const temporary=tempFiles(cache);
        check("workers own distinct temporary files",temporary.length === 2 && temporary.some(p=>p.includes(".tmp-"+first.pid+"-")) && temporary.some(p=>p.includes(".tmp-"+second.pid+"-")));
        check("shared-cache stable path absent while both builds held",!fs.existsSync(artifactPath));
        for (const [child,queue,output,errors] of [[first,firstMessages,firstOutput,firstErrors],[second,secondMessages,secondOutput,secondErrors]]) {
            select(child,queue,output,errors);
            await command("release");
        }
        let successfulPublications=0;
        for (const [child,queue,output,errors] of [[first,firstMessages,firstOutput,firstErrors],[second,secondMessages,secondOutput,secondErrors]]) {
            select(child,queue,output,errors);
            const published=await waitForMessage(m=>m.event === "rename" && m.path === artifactPath,"shared-cache publication");
            if (!published.error) successfulPublications++;
            // Windows can deny replacement of an existing open destination. The losing
            // worker must release its private temporary file, and the winner must publish.
            const competingPublication=process.platform === "win32" && published.code === "EPERM" &&
                published.syscall === "rename" && published.destination === artifactPath;
            check("worker publication or Windows replacement contention "+child.pid,!published.error || competingPublication,published.message);
            if (published.error) {
                const cleanup=await waitForMessage(m=>m.event === "temp-cleanup" && m.path.includes(".tmp-"+child.pid+"-"),"shared-cache losing worker cleanup");
                check("losing worker removed its temporary artifact",!cleanup.error);
            }
        }
        check("at least one worker successfully published",successfulPublications > 0);
        check("shared-cache final artifact exact",(coding === "zstd" ? zlib.zstdDecompressSync : zlib.gunzipSync)(fs.readFileSync(artifactPath)).equals(expected));
        const hits=await Promise.all(Array.from({length:20},(_,i)=>request(port+i%2,"/static/resource.txt",coding)));
        check("both workers reuse complete shared artifact",hits.every(r=>r.status === 200 && r.headers["content-encoding"] === coding && Number(r.headers["content-length"]) === r.body.length && (coding === "zstd" ? zlib.zstdDecompressSync : zlib.gunzipSync)(r.body).equals(expected)));
        check("shared-cache publication leaves no temporary files",tempFiles(cache).length === 0);
    } finally {
        if (second) { select(second,secondMessages,secondOutput,secondErrors); await stopFixture(); }
        select(first,firstMessages,firstOutput,firstErrors);
    }
}

async function run() {
    applicationPath=fs.mkdtempSync(path.join(os.tmpdir(),"achieve-compression-"));
    const staticPath=path.join(applicationPath,"static");
    fs.mkdirSync(staticPath,{recursive:true});
    const sourcePath=path.join(staticPath,"resource.txt");
    const pingPath=path.join(staticPath,"ping.txt");
    const servletPath=path.join(applicationPath,"servlets","request-headers.jss.cjs");
    const cachePath=path.join(applicationPath,".compression-cache");
    const cacheStaticPath=path.join(cachePath,"static");
    const gzipPath=path.join(cacheStaticPath,"resource.txt.gz");
    const deflatePath=path.join(cacheStaticPath,"resource.txt.zl");
    const original=Buffer.from("Achieve asynchronous compression fixture.\n".repeat(100));
    fs.writeFileSync(sourcePath,original);
    fs.writeFileSync(pingPath,"pong\n");
    fs.writeFileSync(path.join(applicationPath,".ordinary-dotfile"),"ordinary dotfile\n");
    fs.mkdirSync(path.dirname(servletPath),{recursive:true});
    fs.writeFileSync(servletPath,
        'exports.servlet = function (session) {\n' +
        '    const headers=session.request.headers;\n' +
        '    return JSON.stringify({\n' +
        '        present:Object.prototype.hasOwnProperty.call(headers,"accept-encoding"),\n' +
        '        value:headers["accept-encoding"] === undefined ? null : headers["accept-encoding"]\n' +
        '    });\n' +
        '};\n');
    fs.mkdirSync(cacheStaticPath,{recursive:true});
    fs.writeFileSync(gzipPath,zlib.gzipSync(original));
    setCurrent(gzipPath);
    fs.writeFileSync(deflatePath,zlib.deflateSync(original));
    setCurrent(deflatePath);

    const port=await startFixture();
    let result=await request(port,"/servlets/request-headers.jss.cjs",undefined);
    let observedHeaders=JSON.parse(result.body.toString());
    check("absent Accept-Encoding remains absent for servlet",
        result.status === 200 && observedHeaders.present === false && observedHeaders.value === null,
        JSON.stringify(observedHeaders));
    result=await request(port,"/servlets/request-headers.jss.cjs","");
    observedHeaders=JSON.parse(result.body.toString());
    check("explicitly empty Accept-Encoding remains present and empty for servlet",
        result.status === 200 && observedHeaders.present === true && observedHeaders.value === "",
        JSON.stringify(observedHeaders));
    result=await request(port,"/static/resource.txt","gzip");
    check("current gzip selected",result.status === 200 && result.headers["content-encoding"] === "gzip");
    check("current gzip exact source",zlib.gunzipSync(result.body).equals(original));
    check("current gzip ETag",/-g"$/.test(result.headers.etag),result.headers.etag);

    result=await request(port,"/static/resource.txt","deflate");
    check("current deflate selected",result.status === 200 && result.headers["content-encoding"] === "deflate");
    check("current deflate exact source",zlib.inflateSync(result.body).equals(original));
    check("current deflate ETag",/-d"$/.test(result.headers.etag),result.headers.etag);

    result=await request(port,"/static/resource.txt"," GZip ");
    check("whitespace and coding case",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","deflate, gzip");
    check("gzip wins equal-quality reverse list",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","gzip, deflate");
    check("gzip wins equal-quality forward list",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","gzip;q=1");
    check("explicit q=1",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","gzip;q=1.000");
    check("three-digit q=1",result.headers["content-encoding"] === "gzip");
    unlinkIfExists(gzipPath);
    let belowIdentityBefore=await state();
    result=await request(port,"/static/resource.txt","gzip;q=0.5");
    let belowIdentityAfter=await state();
    check("implicit identity outranks fractional gzip",result.headers["content-encoding"] === undefined && result.body.equals(original));
    check("fractional gzip below identity starts no generation",belowIdentityAfter.gzip === belowIdentityBefore.gzip,JSON.stringify({before:belowIdentityBefore,after:belowIdentityAfter}));
    check("fractional gzip below identity creates no artifact",!fs.existsSync(gzipPath));
    fs.writeFileSync(gzipPath,zlib.gzipSync(original));
    setCurrent(gzipPath);
    result=await request(port,"/static/resource.txt","gzip;q=0.");
    check("q=0 excludes gzip",result.headers["content-encoding"] === undefined && result.body.equals(original));
    result=await request(port,"/static/resource.txt","gzip;q=0.5, deflate;q=1");
    check("highest quality selects deflate",result.headers["content-encoding"] === "deflate");
    result=await request(port,"/static/resource.txt","*;q=0.5");
    check("implicit identity outranks fractional wildcard",result.headers["content-encoding"] === undefined);
    result=await request(port,"/static/resource.txt","*");
    check("gzip wins wildcard tie",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","gzip;q=0, *;q=1");
    check("explicit gzip exclusion overrides wildcard",result.headers["content-encoding"] === "deflate");
    result=await request(port,"/static/resource.txt","gzip;q=0.2, *;q=0.8, identity;q=0.5");
    check("explicit gzip quality overrides wildcard",result.headers["content-encoding"] === "deflate");
    result=await request(port,"/static/resource.txt","identity;q=0, *;q=1");
    check("explicit identity exclusion preserves compressed wildcard",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","*;q=0, identity;q=1");
    check("explicit identity overrides excluded wildcard",result.headers["content-encoding"] === undefined && result.body.equals(original));
    result=await request(port,"/static/resource.txt","gzip;q=0, gzip;q=1");
    check("duplicate coding retains highest quality",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","br, gzip");
    check("unsupported br does not hide gzip",result.headers["content-encoding"] === "gzip");
    result=await request(port,"/static/resource.txt","gzip;q=abc, deflate");
    check("malformed member ignored",result.headers["content-encoding"] === "deflate");
    result=await request(port,"/static/resource.txt","gzip;q=1.5, deflate");
    check("out-of-range q member ignored",result.headers["content-encoding"] === "deflate");
    result=await request(port,"/static/resource.txt","gzip;foo=bar, deflate");
    check("unsupported parameter member ignored",result.headers["content-encoding"] === "deflate");
    result=await request(port,"/static/resource.txt",", gzip,");
    check("empty list members ignored",result.headers["content-encoding"] === "gzip");
    unlinkIfExists(gzipPath);
    unlinkIfExists(deflatePath);
    let allExcludedBefore=await state();
    result=await request(port,"/static/resource.txt","gzip;q=0, deflate;q=0, identity;q=0");
    let allExcludedAfter=await state();
    check("all representations excluded",result.status === 406 && result.headers["content-encoding"] === undefined && result.headers.vary === "Accept-Encoding" && result.headers.etag === undefined && result.body.toString() === "No acceptable representation is available.");
    check("all representations excluded start no generation",allExcludedAfter.gzip === allExcludedBefore.gzip && allExcludedAfter.deflate === allExcludedBefore.deflate,JSON.stringify({before:allExcludedBefore,after:allExcludedAfter}));
    check("all representations excluded create no artifacts",!fs.existsSync(gzipPath) && !fs.existsSync(deflatePath));
    result=await request(port,"/static/resource.txt","gzip;q=0, deflate;q=0, identity;q=0",{},"HEAD");
    check("HEAD 406 suppresses body",result.status === 406 && result.headers.vary === "Accept-Encoding" && result.body.length === 0);
    fs.writeFileSync(gzipPath,zlib.gzipSync(original));
    setCurrent(gzipPath);
    fs.writeFileSync(deflatePath,zlib.deflateSync(original));
    setCurrent(deflatePath);

    let currentState=await state();
    check("current artifacts start no generation",currentState.gzip === 0 && currentState.deflate === 0,JSON.stringify(currentState));
    result=await request(port,"/.compression-cache/",undefined);
    check("direct cache directory request forbidden",result.status === 403 && result.body.toString() === "Access to this resource is forbidden.");
    result=await request(port,"/.compression-cache/static/resource.txt.gz","gzip");
    let recursionState=await state();
    check("direct cache file request forbidden",result.status === 403 && result.headers["content-encoding"] === undefined && result.body.toString() === "Access to this resource is forbidden.");
    result=await request(port,"/.compression-cache/static/resource.txt.gz",undefined,{},"HEAD");
    check("direct cache HEAD forbidden",result.status === 403 && result.body.length === 0);
    result=await request(port,"/mapped-cache-file",undefined);
    check("exact route cannot expose cache",result.status === 403 && result.body.toString() === "Access to this resource is forbidden.");
    result=await request(port,"/mapped-cache/static/resource.txt.gz",undefined);
    check("subtree route cannot expose cache",result.status === 403 && result.body.toString() === "Access to this resource is forbidden.");
    result=await request(port,"/.ordinary-dotfile",undefined);
    check("ordinary dotfile remains available",result.status === 200 && result.body.toString() === "ordinary dotfile\n");
    check("direct cache request starts no recursive generation",recursionState.gzip === currentState.gzip && recursionState.deflate === currentState.deflate,JSON.stringify(recursionState));
    check("no recursive .compression-cache tree",!fs.existsSync(path.join(cachePath,".compression-cache")));
    check("source directory has no sibling artifacts",!fs.existsSync(sourcePath+".gz") && !fs.existsSync(sourcePath+".zl"));

    unlinkIfExists(gzipPath);
    await command("hold");
    let lowerBefore=await state();
    result=await request(port,"/static/resource.txt","gzip;q=1, deflate;q=0.8, identity;q=0.5");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","preferred gzip generation start");
    let lowerAfter=await state();
    check("current lower-ranked deflate selected",result.status === 200 && result.headers["content-encoding"] === "deflate" && zlib.inflateSync(result.body).equals(original));
    check("only preferred missing encoding generated",lowerAfter.gzip-lowerBefore.gzip === 1 && lowerAfter.deflate-lowerBefore.deflate === 0,JSON.stringify({before:lowerBefore,after:lowerAfter}));
    await command("release");
    await waitForRename(gzipPath,false,"preferred gzip publication");

    fs.rmSync(cachePath,{recursive:true,force:true});
    await command("hold");
    result=await request(port,"/static/resource.txt","gzip");
    const identityTag=result.headers.etag;
    check("missing artifact returns identity",result.status === 200 && result.headers["content-encoding"] === undefined && result.body.equals(original));
    check("missing artifact identity ETag",/-i"$/.test(identityTag),identityTag);
    const pipeline= await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","missing gzip start");
    check("compression input uses an opened descriptor",pipeline.sourceHasDescriptor === true);
    check("nested cache directory created in background",fs.existsSync(cacheStaticPath));
    check("no stable partial artifact",!fs.existsSync(gzipPath));
    let ping=await request(port,"/static/ping.txt","identity");
    check("event loop responsive while compression held",ping.status === 200 && ping.body.toString() === "pong\n");
    await command("release");
    await waitForRename(gzipPath,false,"missing gzip publication");
    check("background gzip artifact appears",fs.existsSync(gzipPath));
    check("nested source path mirrored in cache",gzipPath === path.join(applicationPath,".compression-cache","static","resource.txt.gz"));
    check("source remains free of sibling artifact",!fs.existsSync(sourcePath+".gz"));
    result=await request(port,"/static/resource.txt","gzip",{"If-None-Match":identityTag});
    check("later request selects gzip",result.status === 200 && result.headers["content-encoding"] === "gzip" && /-g"$/.test(result.headers.etag));

    const replacementGzip=zlib.gzipSync(original,{level:1});
    fs.writeFileSync(gzipPath+".replacement",replacementGzip);
    await command("replace-artifact");
    result=await request(port,"/static/resource.txt","gzip");
    check("cache hit validates and serves the artifact opened after replacement",
        result.status === 200 && result.headers["content-encoding"] === "gzip" && result.body.equals(replacementGzip));

    unlinkIfExists(gzipPath);
    await command("hold");
    let forbiddenBefore=await state();
    result=await request(port,"/static/resource.txt","gzip, identity;q=0");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","identity-forbidden gzip start");
    let forbiddenAfter=await state();
    check("missing compressed artifact with identity forbidden returns 406",result.status === 406 && result.headers.vary === "Accept-Encoding" && result.headers.etag === undefined && result.body.toString() === "No acceptable representation is available.");
    check("identity-forbidden miss schedules gzip",forbiddenAfter.gzip-forbiddenBefore.gzip === 1 && forbiddenAfter.deflate-forbiddenBefore.deflate === 0,JSON.stringify({before:forbiddenBefore,after:forbiddenAfter}));
    result=await request(port,"/static/resource.txt","gzip, identity;q=0",{},"HEAD");
    check("identity-forbidden HEAD returns bodyless 406",result.status === 406 && result.body.length === 0 && result.headers.vary === "Accept-Encoding");
    await command("release");
    await waitForRename(gzipPath,false,"identity-forbidden gzip publication");

    unlinkIfExists(gzipPath);
    await command("hold");
    let before=await state();
    let concurrent=await Promise.all(Array.from({length:20},() => request(port,"/static/resource.txt","gzip")));
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","concurrent gzip start");
    let after=await state();
    check("20 simultaneous misses return identity",concurrent.every(item => item.status === 200 && item.headers["content-encoding"] === undefined && item.body.equals(original)));
    check("20 simultaneous misses start one job",after.gzip-before.gzip === 1,after.gzip-before.gzip);
    await command("release");
    await waitForRename(gzipPath,false,"concurrent gzip publication");

    unlinkIfExists(gzipPath);
    unlinkIfExists(deflatePath);
    await command("hold");
    before=await state();
    let independent=await Promise.all([request(port,"/static/resource.txt","gzip"),request(port,"/static/resource.txt","deflate")]);
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","independent gzip start");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "deflate","independent deflate start");
    after=await state();
    check("gzip and deflate misses return identity",independent.every(item => item.headers["content-encoding"] === undefined));
    check("gzip and deflate jobs independent",after.gzip-before.gzip === 1 && after.deflate-before.deflate === 1,JSON.stringify({before:before,after:after}));
    await command("release");
    await waitForRename(gzipPath,false,"independent gzip publication");
    await waitForRename(deflatePath,false,"independent deflate publication");

    const oldArtifact=Buffer.from("old stable gzip artifact");
    fs.writeFileSync(gzipPath,oldArtifact);
    setStale(sourcePath,gzipPath);
    await command("hold");
    result=await request(port,"/static/resource.txt","gzip");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","stale gzip start");
    check("stale artifact returns identity",result.headers["content-encoding"] === undefined && result.body.equals(original));
    check("stale stable artifact untouched while held",fs.readFileSync(gzipPath).equals(oldArtifact));
    await command("release");
    await waitForRename(gzipPath,false,"stale gzip publication");

    const stableMtimeSeconds=Math.floor(Date.now()/1000)-10;
    const sameSizeChanged=Buffer.from(original);
    sameSizeChanged[0]=sameSizeChanged[0] === 65 ? 66 : 65;
    fs.writeFileSync(sourcePath,original);
    fs.utimesSync(sourcePath,stableMtimeSeconds,stableMtimeSeconds);
    const freshnessBefore=fs.statSync(sourcePath);
    fs.writeFileSync(gzipPath,zlib.gzipSync(original));
    fs.writeFileSync(deflatePath,zlib.deflateSync(original));
    const reuseBefore=await state();
    const unchangedGzipFirst=await request(port,"/static/resource.txt","gzip");
    const unchangedGzipSecond=await request(port,"/static/resource.txt","gzip");
    const unchangedDeflateFirst=await request(port,"/static/resource.txt","deflate");
    const unchangedDeflateSecond=await request(port,"/static/resource.txt","deflate");
    const reuseAfter=await state();
    check("unchanged gzip artifact is reused without regeneration",
        unchangedGzipFirst.headers["content-encoding"] === "gzip" &&
        unchangedGzipSecond.headers.etag === unchangedGzipFirst.headers.etag &&
        zlib.gunzipSync(unchangedGzipSecond.body).equals(original) &&
        reuseAfter.gzip === reuseBefore.gzip);
    check("unchanged deflate artifact is reused without regeneration",
        unchangedDeflateFirst.headers["content-encoding"] === "deflate" &&
        unchangedDeflateSecond.headers.etag === unchangedDeflateFirst.headers.etag &&
        zlib.inflateSync(unchangedDeflateSecond.body).equals(original) &&
        reuseAfter.deflate === reuseBefore.deflate);

    await delay(10);
    fs.writeFileSync(sourcePath,sameSizeChanged);
    fs.utimesSync(sourcePath,stableMtimeSeconds,stableMtimeSeconds);
    const freshnessAfter=fs.statSync(sourcePath);
    const ctimeFreshnessAvailable=(
        freshnessAfter.mtimeMs === freshnessBefore.mtimeMs &&
        freshnessAfter.size === freshnessBefore.size &&
        freshnessAfter.ctimeMs !== freshnessBefore.ctimeMs &&
        freshnessAfter.ctimeMs > fs.statSync(gzipPath).mtimeMs &&
        freshnessAfter.ctimeMs > fs.statSync(deflatePath).mtimeMs
    );
    if (ctimeFreshnessAvailable) {
        const gzipRefreshBefore=await state();
        result=await request(port,"/static/resource.txt","gzip",{"If-None-Match":unchangedGzipFirst.headers.etag});
        check("changed source rejects stale gzip ETag",
            result.status === 200 && result.headers["content-encoding"] === undefined && result.body.equals(sameSizeChanged));
        await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","preserved-mtime gzip regeneration start");
        await waitForRename(gzipPath,false,"preserved-mtime gzip publication");
        const gzipRefreshAfter=await state();
        check("changed source starts one gzip regeneration",gzipRefreshAfter.gzip-gzipRefreshBefore.gzip === 1,gzipRefreshAfter.gzip-gzipRefreshBefore.gzip);
        result=await request(port,"/static/resource.txt","gzip");
        check("regenerated gzip contains current source",result.headers["content-encoding"] === "gzip" && zlib.gunzipSync(result.body).equals(sameSizeChanged));

        const deflateRefreshBefore=await state();
        result=await request(port,"/static/resource.txt","deflate",{"If-None-Match":unchangedDeflateFirst.headers.etag});
        check("changed source rejects stale deflate ETag",
            result.status === 200 && result.headers["content-encoding"] === undefined && result.body.equals(sameSizeChanged));
        await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "deflate","preserved-mtime deflate regeneration start");
        await waitForRename(deflatePath,false,"preserved-mtime deflate publication");
        const deflateRefreshAfter=await state();
        check("changed source starts one deflate regeneration",deflateRefreshAfter.deflate-deflateRefreshBefore.deflate === 1,deflateRefreshAfter.deflate-deflateRefreshBefore.deflate);
        result=await request(port,"/static/resource.txt","deflate");
        check("regenerated deflate contains current source",result.headers["content-encoding"] === "deflate" && zlib.inflateSync(result.body).equals(sameSizeChanged));
    } else {
        skip("preserved-mtime compressed-artifact freshness",JSON.stringify({before:freshnessBefore,after:freshnessAfter}));
    }

    unlinkIfExists(gzipPath);
    fs.writeFileSync(sourcePath,original);
    fs.utimesSync(sourcePath,stableMtimeSeconds,stableMtimeSeconds);
    const inPlaceBefore=fs.statSync(sourcePath);
    await command("hold");
    result=await request(port,"/static/resource.txt","gzip");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","same-size source-change gzip start");
    await delay(10);
    fs.writeFileSync(sourcePath,sameSizeChanged);
    fs.utimesSync(sourcePath,stableMtimeSeconds,stableMtimeSeconds);
    const inPlaceAfter=fs.statSync(sourcePath);
    const inPlaceMetadataAvailable=(
        inPlaceAfter.mtimeMs === inPlaceBefore.mtimeMs &&
        inPlaceAfter.size === inPlaceBefore.size &&
        inPlaceAfter.ctimeMs !== inPlaceBefore.ctimeMs
    );
    await command("release");
    const inPlaceOutcome=await waitForMessage(message =>
        message.event === "temp-cleanup" ||
        (message.event === "rename" && message.path === gzipPath),
        "same-size source-change compression outcome");
    if (inPlaceMetadataAvailable) {
        check("same-size source change discards obsolete compression output",
            inPlaceOutcome.event === "temp-cleanup" && !fs.existsSync(gzipPath),JSON.stringify(inPlaceOutcome));
    } else {
        skip("same-size asynchronous source-change metadata",JSON.stringify({before:inPlaceBefore,after:inPlaceAfter}));
    }

    unlinkIfExists(gzipPath);
    const replacementPath=sourcePath+".replacement";
    const previousPath=sourcePath+".previous";
    unlinkIfExists(replacementPath);
    unlinkIfExists(previousPath);
    fs.writeFileSync(sourcePath,original);
    fs.utimesSync(sourcePath,stableMtimeSeconds,stableMtimeSeconds);
    const replacementBefore=fs.statSync(sourcePath);
    await command("hold");
    result=await request(port,"/static/resource.txt","gzip");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","source-replacement gzip start");
    fs.writeFileSync(replacementPath,sameSizeChanged);
    fs.utimesSync(replacementPath,stableMtimeSeconds,stableMtimeSeconds);
    let replacementError;
    try {
        fs.renameSync(sourcePath,previousPath);
        fs.renameSync(replacementPath,sourcePath);
    } catch (err) {
        replacementError=err;
    }
    const replacementAfter=replacementError ? undefined : fs.statSync(sourcePath);
    const replacementMetadataAvailable=(
        !replacementError &&
        replacementAfter.mtimeMs === replacementBefore.mtimeMs &&
        replacementAfter.size === replacementBefore.size &&
        (replacementAfter.dev !== replacementBefore.dev || replacementAfter.ino !== replacementBefore.ino)
    );
    await command("release");
    const replacementOutcome=await waitForMessage(message =>
        message.event === "temp-cleanup" ||
        (message.event === "rename" && message.path === gzipPath),
        "source-replacement compression outcome");
    if (replacementMetadataAvailable) {
        check("source replacement discards obsolete compression output",
            replacementOutcome.event === "temp-cleanup" && !fs.existsSync(gzipPath),JSON.stringify(replacementOutcome));
    } else {
        skip("asynchronous source-replacement identity",
            replacementError ? replacementError.code+" "+replacementError.message : JSON.stringify({before:replacementBefore,after:replacementAfter}));
    }
    unlinkIfExists(gzipPath);
    unlinkIfExists(replacementPath);
    unlinkIfExists(previousPath);
    fs.writeFileSync(sourcePath,original);

    unlinkIfExists(gzipPath);
    await command("hold");
    let outputBefore=consoleOutput.length;
    let errorsBefore=consoleErrors.length;
    result=await request(port,"/static/resource.txt","gzip");
    await waitForMessage(message => message.event === "pipeline-start" && message.encoding === "gzip","source-change gzip start");
    const changed=Buffer.concat([original,Buffer.from("changed\n")]);
    fs.writeFileSync(sourcePath,changed);
    let changedTime=new Date(Date.now()+2000);
    fs.utimesSync(sourcePath,changedTime,changedTime);
    await command("release");
    await waitForMessage(message => message.event === "temp-cleanup","source-change cleanup");
    check("source change does not publish obsolete artifact",!fs.existsSync(gzipPath));
    check("source change produces no server warning or error",
        consoleOutput.length === outputBefore && consoleErrors.length === errorsBefore,
        consoleOutput.slice(outputBefore).join("") + consoleErrors.slice(errorsBefore).join(""));

    await command("fail-write");
    errorsBefore=consoleErrors.length;
    result=await request(port,"/static/resource.txt","gzip");
    check("forced pipeline failure leaves identity successful",result.status === 200 && result.headers["content-encoding"] === undefined && result.body.equals(changed));
    await waitForMessage(message => message.event === "temp-cleanup","failed-write cleanup");
    check("failed temporary output cleaned",tempFiles(cachePath).length === 0,tempFiles(cachePath).join(","));
    await new Promise(resolve => setTimeout(resolve,25));
    const serverLogDirectory=path.join(applicationPath,"logs","server");
    const serverLog=fs.readFileSync(path.join(serverLogDirectory,fs.readdirSync(serverLogDirectory)[0]),"utf8");
    check("pipeline failure logged",serverLog.includes("Compression failed"));
    check("production pipeline failure is not written to console",consoleErrors.length === errorsBefore);

    result=await request(port,"/static/resource.txt","gzip");
    check("retry after pipeline failure returns identity",result.status === 200 && result.headers["content-encoding"] === undefined);
    await waitForRename(gzipPath,false,"pipeline-failure retry publication");
    check("retry after pipeline failure publishes",fs.existsSync(gzipPath));

    fs.writeFileSync(gzipPath,oldArtifact);
    setStale(sourcePath,gzipPath);
    await command("fail-rename");
    result=await request(port,"/static/resource.txt","gzip");
    check("rename failure request remains identity",result.status === 200 && result.headers["content-encoding"] === undefined);
    await waitForRename(gzipPath,true,"forced rename failure");
    await waitForMessage(message => message.event === "temp-cleanup","rename-failure cleanup");
    check("failed replacement retains old stable artifact",fs.readFileSync(gzipPath).equals(oldArtifact));

    result=await request(port,"/static/resource.txt","gzip");
    check("retry after rename failure returns identity",result.status === 200 && result.headers["content-encoding"] === undefined);
    await waitForRename(gzipPath,false,"rename-failure retry publication");
    check("retry after rename failure publishes",zlib.gunzipSync(fs.readFileSync(gzipPath)).equals(changed));
    // An exclusive-open collision must never delete another job's file.
    unlinkIfExists(gzipPath);
    await command("collide-temp");
    result=await request(port,"/static/resource.txt","gzip");
    const collision=await waitForMessage(message=>message.event === "temp-collision","temporary collision");
    await waitForMessage(message=>message.event === "pipeline-done" && message.path === collision.path && message.error,"collision failure");
    check("exclusive-open collision preserves existing file",fs.existsSync(collision.path) && fs.readFileSync(collision.path,"utf8") === "existing temporary file");
    unlinkIfExists(collision.path);
    result=await request(port,"/static/resource.txt","gzip");
    await waitForRename(gzipPath,false,"collision retry publication");
    check("collision retry publishes valid artifact",zlib.gunzipSync(fs.readFileSync(gzipPath)).equals(changed));

    // Replace the source after identity selection but before the background open.
    const raceSource=path.join(staticPath,"source-race.txt");
    const raceArtifact=path.join(cacheStaticPath,"source-race.txt.gz");
    for (const kind of (process.platform === "linux" ? ["replace-source","fifo-source"] : ["replace-source"])) {
        fs.writeFileSync(raceSource,original);
        const before=await state();
        await command(kind);
        result=await request(port,"/static/source-race.txt","gzip");
        await waitForMessage(message=>message.event === "source-replaced","background source replacement");
        check(kind+" preserves identity response",result.status === 200 && result.body.equals(original));
        const health=await request(port,"/static/ping.txt","identity");
        check(kind+" rejects changed source without blocking",health.status === 200 && JSON.stringify(await state()) === JSON.stringify(before) && !fs.existsSync(raceArtifact));
        fs.unlinkSync(raceSource);
        fs.unlinkSync(raceSource+".original");
    }

    // A nonregular cache entry must not be streamed or replaced by a build.
    unlinkIfExists(gzipPath);
    if (process.platform === "linux") {
        childProcess.execFileSync("mkfifo",[gzipPath]);
    } else fs.mkdirSync(gzipPath);
    let nonregularBefore=await state();
    result=await request(port,"/static/resource.txt","gzip");
    check("nonregular artifact falls back to identity",result.status === 200 && result.headers["content-encoding"] === undefined && result.body.equals(changed));
    check("nonregular artifact starts no generation",JSON.stringify(await state()) === JSON.stringify(nonregularBefore));
    if (process.platform === "linux") fs.unlinkSync(gzipPath); else fs.rmdirSync(gzipPath);

    // Cache parent links must not redirect creation into a different directory.
    const outside=fs.mkdtempSync(path.join(os.tmpdir(),"achieve-cache-outside-"));
    const aliasSource=path.join(applicationPath,"redirected");
    const aliasCache=path.join(cachePath,"redirected");
    fs.mkdirSync(aliasSource);
    fs.writeFileSync(path.join(aliasSource,"item.txt"),original);
    try {
        fs.symlinkSync(outside,aliasCache,process.platform === "win32" ? "junction" : "dir");
        let before=await state();
        result=await request(port,"/redirected/item.txt","gzip");
        check("redirected cache parent returns identity",result.status === 200 && result.body.equals(original) && !result.headers["content-encoding"]);
        check("redirected cache parent starts no generation",JSON.stringify(await state()) === JSON.stringify(before) && fs.readdirSync(outside).length === 0);
        fs.unlinkSync(aliasCache);
        const missing=path.join(outside,"missing");
        fs.symlinkSync(missing,aliasCache,process.platform === "win32" ? "junction" : "dir");
        result=await request(port,"/redirected/item.txt","gzip");
        check("dangling cache parent returns identity",result.status === 200 && result.body.equals(original) && !result.headers["content-encoding"]);
        check("dangling cache parent starts no generation",JSON.stringify(await state()) === JSON.stringify(before) && !fs.existsSync(missing));
    } finally {
        try {fs.unlinkSync(aliasCache);} catch (err) {if (err.code !== "ENOENT") throw err;}
        fs.rmdirSync(outside);
    }

    unlinkIfExists(gzipPath);
    messages.length=0;
    await verifySharedPublication(port,gzipPath,changed);
    check("no orphan compression temporary files",tempFiles(cachePath).length === 0,tempFiles(cachePath).join(","));
    check("source tree remains free of compressed siblings",!fs.existsSync(sourcePath+".gz") && !fs.existsSync(sourcePath+".zl"));
}

// RFC 8878 frame header and block boundaries, independently of the Node decoder.
function zstdWindows(bytes) {
    let offset=0;
    const windows=[];
    while (offset<bytes.length) {
        assert.equal(bytes.readUInt32LE(offset),0xfd2fb528);
        offset+=4;
        const descriptor=bytes[offset++], single=Boolean(descriptor&32);
        const contentSizeBytes=[single ? 1 : 0,2,4,8][descriptor>>6];
        let window;
        if (!single) {
            const wd=bytes[offset++], base=2**(10+(wd>>3));
            window=base+base/8*(wd&7);
        }
        offset+=[0,1,2,4][descriptor&3];
        if (single) {
            let size=0n;
            for (let i=0;i<contentSizeBytes;i++) size+=BigInt(bytes[offset+i])<<BigInt(8*i);
            window=Number(size+(contentSizeBytes===2 ? 256n : 0n));
        }
        offset+=contentSizeBytes;
        windows.push(window);
        let last=false;
        while (!last) {
            const block=bytes.readUIntLE(offset,3), type=(block>>1)&3;
            assert.notEqual(type,3);
            last=Boolean(block&1);
            offset+=3+(type===1 ? 1 : block>>3);
            assert.ok(offset<=bytes.length);
        }
        if (descriptor&4) offset+=4;
    }
    assert.equal(offset,bytes.length);
    assert.ok(windows.length>0);
    return windows;
}

async function verifyZstd() {
    const maxWindow=8*1024*1024;
    const original=Buffer.alloc(10*1024*1024,65);
    // Streaming negative control with 16 MiB window, using a distinct source >16 MiB.
    const {Readable}=require("node:stream");
    const oversized=Buffer.alloc(17*1024*1024,66);
    const encoder=zlib.createZstdCompress({params:{[zlib.constants.ZSTD_c_windowLog]:24}});
    const chunks=[];
    const collecting=(async()=>{for await (const chunk of encoder) chunks.push(chunk);})();
    Readable.from([oversized]).pipe(encoder);
    await collecting;
    const negative=Buffer.concat(chunks);
    check("RFC 8878 parser detects oversized negative control",zstdWindows(negative).some(w=>w>maxWindow));
    for (const [index,protocol] of ["http","https","h2c","h2s"].entries()) {
        transport=protocol;
        messages=[]; consoleOutput=[]; consoleErrors=[];
        applicationPath=fs.mkdtempSync(path.join(os.tmpdir(),"achieve-zstd-"));
        const port=19040+index*2;
        const source=path.join(applicationPath,"static","resource.txt");
        const artifact=path.join(applicationPath,".compression-cache","static","resource.txt.zst");
        fs.mkdirSync(path.dirname(source),{recursive:true});
        fs.writeFileSync(source,original);
        const get=(encoding,headers={},method="GET")=>request(port,"/static/resource.txt",encoding,headers,method);
        const identity=r=>r.status===200 && !r.headers["content-encoding"] && r.body.equals(original);
        const coded=r=>r.status===200 && r.headers["content-encoding"]==="zstd" &&
            Number(r.headers["content-length"])===r.body.length && r.headers.vary==="Accept-Encoding" &&
            zlib.zstdDecompressSync(r.body).equals(original) && zstdWindows(r.body).every(w=>w<=maxWindow);
        try {
            await startFixture(port);
            check(protocol+" default disabled",identity(await get("zstd")) && !fs.existsSync(artifact));
            check(protocol+" disabled zstd and identity forbidden",(await get("zstd,identity;q=0")).status===406);
            await stopFixture();
            messages=[];
            await startFixture(port,true,false);
            const plain=await get("gzip");
            check(protocol+" zstd independent of gzip/deflate",identity(plain));
            await command("hold");
            const cold=await Promise.all(Array.from({length:6},()=>get("zstd")));
            check(protocol+" concurrent cold identity",cold.every(identity));
            const started=await waitForMessage(m=>m.event==="pipeline-start" && m.encoding==="zstd","zstd pipeline");
            check(protocol+" descriptor and one job",started.sourceHasDescriptor && (await state()).zstd===1);
            check(protocol+" cold identity exclusion",(await get("zstd,identity;q=0")).status===406);
            await command("release");
            await waitForRename(artifact,false,"zstd publication");
            const warm=await get("ZsTd");
            check(protocol+" warm exact frame and RFC window",coded(warm) && warm.headers.etag.endsWith('-z"') && zstdWindows(warm.body).includes(maxWindow));
            check(protocol+" warm cache reuse",coded(await get("zstd")) && (await state()).zstd===1);
            check(protocol+" distinct identity validator",plain.headers.etag!==warm.headers.etag);
            const head=await get("zstd",{},"HEAD");
            check(protocol+" HEAD representation metadata",head.status===200 && head.body.length===0 && head.headers.etag===warm.headers.etag && head.headers["content-length"]===warm.headers["content-length"] && head.headers["content-encoding"]==="zstd" && head.headers.vary==="Accept-Encoding");
            const matching=await get("zstd",{"if-none-match":warm.headers.etag});
            check(protocol+" 304 metadata",matching.status===304 && matching.body.length===0 && matching.headers.vary==="Accept-Encoding" && matching.headers.etag===warm.headers.etag);
            check(protocol+" cross-representation precondition",(await get("zstd",{"if-match":plain.headers.etag})).status===412);
            check(protocol+" wildcard",coded(await get("*")));
            check(protocol+" explicit exclusion overrides wildcard",identity(await get("*,zstd;q=0")));
            check(protocol+" implicit identity quality",identity(await get("zstd;q=0.5")));
            await command("zstd-off");
            check(protocol+" explicit disable ignores cached artifact",identity(await get("zstd")));
            await command("zstd-invalid");
            check(protocol+" invalid configuration leaves feature disabled",identity(await get("zstd")));
            await command("zstd-unavailable");
            check(protocol+" unavailable API leaves feature disabled",identity(await get("zstd")));
            await command("zstd-on");
            check(protocol+" explicit re-enable reuses artifact",coded(await get("zstd")));
            await stopFixture();
            messages=[];
            await startFixture(port,true,true);
            for (const [coding,extension,compressor] of [["gzip",".gz",zlib.gzipSync],["deflate",".zl",zlib.deflateSync]]) {
                const target=artifact.slice(0,-4)+extension;
                fs.writeFileSync(target,compressor(original));
                setCurrent(target);
            }
            check(protocol+" equal quality prefers zstd",coded(await get("gzip,deflate,zstd")));
            check(protocol+" higher gzip quality wins",(await get("gzip,zstd;q=0.5")).headers["content-encoding"]==="gzip");
            check(protocol+" gzip still preferred to deflate",(await get("gzip,deflate,zstd;q=0")).headers["content-encoding"]==="gzip");
            check(protocol+" higher deflate quality wins",(await get("gzip;q=0.8,deflate,zstd;q=0.7")).headers["content-encoding"]==="deflate");
            check(protocol+" explicit zstd over zero wildcard",coded(await get("*;q=0,zstd")));
            check(protocol+" all excluded",(await get("*;q=0")).status===406);
            fs.unlinkSync(artifact);
            await command("fail-write");
            check(protocol+" write failure identity fallback",identity(await get("zstd")));
            await waitForMessage(m=>m.event==="temp-cleanup","zstd write cleanup");
            check(protocol+" failed artifact absent",!fs.existsSync(artifact) && tempFiles(path.dirname(artifact)).length===0);
            check(protocol+" retry identity",identity(await get("zstd")));
            await waitForRename(artifact,false,"zstd retry publication");
            check(protocol+" retry exact representation",coded(await get("zstd")));
            fs.unlinkSync(artifact);
            await command("fail-rename");
            check(protocol+" publication failure identity fallback",identity(await get("zstd")));
            await waitForRename(artifact,true,"zstd publication failure");
            await waitForMessage(m=>m.event==="temp-cleanup","zstd publication cleanup");
            check(protocol+" publication failure leaves no artifact or temp",!fs.existsSync(artifact) && tempFiles(path.dirname(artifact)).length===0);
            check(protocol+" publication retry identity",identity(await get("zstd")));
            await waitForRename(artifact,false,"zstd publication retry");
            check(protocol+" publication retry exact representation",coded(await get("zstd")));
            fs.unlinkSync(artifact);
            messages.length=0;
            await verifySharedPublication(port,artifact,original,"zstd");
            check(protocol+" shared artifact RFC window",zstdWindows(fs.readFileSync(artifact)).every(w=>w<=maxWindow));
        } finally {
            await stopFixture();
            fs.rmSync(applicationPath,{recursive:true,force:true});
            applicationPath=undefined;
        }
    }
}
(async function () {
    try {
        await run();
        await stopFixture();
        fs.rmSync(applicationPath,{recursive:true,force:true});
        applicationPath=undefined;
        await verifyZstd();
    } finally {
        await stopFixture();
        if (applicationPath) fs.rmSync(applicationPath,{recursive:true,force:true});
    }
    if (failures) {
        console.error(failures + " compression verification test(s) failed.");
        process.exitCode=1;
    } else {
        console.log("All compression artifact verification tests passed with " + skips + " skip(s).");
    }
})().catch(err => {
    console.error(err);
    process.exitCode=1;
});
