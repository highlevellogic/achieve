const fs = require("node:fs");
const stream = require("node:stream");

const realCreateWriteStream = fs.createWriteStream;
const realRename = fs.rename;
const realOpenSync = fs.openSync;
const realUnlink = fs.unlink;
const realPipeline = stream.pipeline;

let holdCompression = false;
let heldWrites = [];
let failWriteOnce = false;
let failRenameOnce = false;
let replaceArtifactOnce = false;
let collideTempOnce = false;
let replaceSourceOnce = false;
let fifoSourceOnce = false;
let starts = {gzip: 0, deflate: 0, zstd: 0};

function send(message) {
    if (process.send) process.send(message);
}

class CompressionGate extends stream.Transform {
    _transform(chunk, encoding, callback) {
        if (!holdCompression) {
            this.push(chunk);
            callback();
            return;
        }
        heldWrites.push({gate: this, chunk: chunk, callback: callback});
    }
}

function releaseCompression() {
    holdCompression = false;
    let writes = heldWrites;
    heldWrites = [];
    for (let write of writes) {
        write.gate.push(write.chunk);
        write.callback();
    }
}

stream.pipeline = function (source, compressor, destination, callback) {
    let encoding = String(destination.path).includes(".gz.tmp-")
        ? "gzip"
        : String(destination.path).includes(".zst.tmp-") ? "zstd" : "deflate";
    starts[encoding]++;
    send({event: "pipeline-start", encoding: encoding, sourceHasDescriptor: Number.isInteger(source.fd)});
    return realPipeline(
        source,
        new CompressionGate(),
        compressor,
        destination,
        function (err) {
            callback(err);
            setImmediate(function () {
                send({event: "pipeline-done", encoding: encoding, path:destination.path, error: Boolean(err)});
            });
        }
    );
};

fs.createWriteStream = function (...args) {
    if (collideTempOnce && String(args[0]).includes(".tmp-")) {
        collideTempOnce = false;
        fs.writeFileSync(args[0],"existing temporary file",{flag:"wx"});
        send({event:"temp-collision",path:args[0]});
    }
    let output = realCreateWriteStream.apply(fs,args);
    if (failWriteOnce && String(args[0]).includes(".tmp-")) {
        failWriteOnce = false;
        output.once("open",function () {
            let err = new Error("Forced compression output failure.");
            err.code = "EIO";
            output.destroy(err);
        });
    }
    return output;
};

fs.openSync = function (target,...args) {
    if (replaceArtifactOnce && String(target).endsWith("resource.txt.gz")) {
        replaceArtifactOnce = false;
        fs.renameSync(target+".replacement",target);
    }
    if ((replaceSourceOnce || fifoSourceOnce) && String(target).endsWith("source-race.txt") && typeof args[0] === "number") {
        // The first numeric open on the foreground identity path precedes the asynchronous job.
        if (replaceSourceOnce === true || fifoSourceOnce === true) {
            if (replaceSourceOnce) replaceSourceOnce="armed";
            if (fifoSourceOnce) fifoSourceOnce="armed";
        } else {
            fs.renameSync(target,target+".original");
            if (fifoSourceOnce) require("node:child_process").execFileSync("mkfifo",[target]);
            else fs.writeFileSync(target,"replacement source");
            replaceSourceOnce=false;
            fifoSourceOnce=false;
            send({event:"source-replaced"});
        }
    }
    return realOpenSync.call(fs,target,...args);
};

fs.rename = function (oldPath,newPath,callback) {
    if (failRenameOnce && String(oldPath).includes(".tmp-")) {
        failRenameOnce = false;
        let err = new Error("Forced compression publication failure.");
        err.code = "EPERM";
        setImmediate(function () {
            callback(err);
            setImmediate(function () {
                send({event: "rename", path: newPath, error: true});
            });
        });
        return;
    }
    realRename.call(fs,oldPath,newPath,function (err) {
        callback(err);
        setImmediate(function () {
            send({event: "rename", path: newPath, error: Boolean(err), code: err?.code, syscall: err?.syscall, destination: err?.dest, message: err?.message});
        });
    });
};

fs.unlink = function (target,callback) {
    realUnlink.call(fs,target,function (err) {
        callback(err);
        if (String(target).includes(".tmp-")) {
            setImmediate(function () {
                send({event: "temp-cleanup", path: target, error: Boolean(err && err.code !== "ENOENT")});
            });
        }
    });
};

const achieve = require("../../achieve");
const port = Number(process.env.ACHIEVE_COMPRESSION_PORT);

achieve.setMode("production");
achieve.setLogPath(process.env.ACHIEVE_COMPRESSION_LOG_PATH);
achieve.setLogging("server");
achieve.setAppPath(process.env.ACHIEVE_COMPRESSION_APP);
achieve.setRouteMap({"/mapped-cache-file":"/.compression-cache/static/resource.txt.gz"});
achieve.setPathMap({"/mapped-cache/":"/.compression-cache/"});
achieve.setCaching(true);
if (process.env.ACHIEVE_COMPRESSION_LEGACY !== "false") achieve.setCompress(true);
if (process.env.ACHIEVE_COMPRESSION_ZSTD === "true") achieve.setZstd(true);

const protocol = process.env.ACHIEVE_COMPRESSION_PROTOCOL || "http";
const credentials = {
    key:fs.readFileSync(require("node:path").join(__dirname,"../logging/test-key.pem")),
    cert:fs.readFileSync(require("node:path").join(__dirname,"../logging/test-cert.pem"))
};
const server = protocol === "http" ? achieve.listen(port)
    : protocol === "https" ? achieve.slisten({...credentials,httpsPort:port})
    : protocol === "h2c" ? achieve.listen2(port)
    : achieve.listen2({...credentials,http2Port:port});
server.on("listening",function () {
    send({event: "ready", port: port});
});

process.on("message",function (message) {
    switch (message.command) {
        case "zstd-off":
            achieve.setZstd(false);
            send({event:"ack",command:message.command});
            break;
        case "zstd-unavailable":
            { const zlib=require("node:zlib"); const create=Object.getOwnPropertyDescriptor(zlib,"createZstdCompress");
              Object.defineProperty(zlib,"createZstdCompress",{value:undefined});
              try { achieve.setZstd(true); } finally { Object.defineProperty(zlib,"createZstdCompress",create); } }
            send({event:"ack",command:message.command});
            break;
        case "zstd-invalid":
            achieve.setZstd("true");
            send({event:"ack",command:message.command});
            break;
        case "zstd-on":
            achieve.setZstd(true);
            send({event:"ack",command:message.command});
            break;
        case "hold":
            holdCompression = true;
            send({event: "ack", command: message.command});
            break;
        case "release":
            releaseCompression();
            send({event: "ack", command: message.command});
            break;
        case "fail-write":
            failWriteOnce = true;
            send({event: "ack", command: message.command});
            break;
        case "fail-rename":
            failRenameOnce = true;
            send({event: "ack", command: message.command});
            break;
        case "replace-source":
            replaceSourceOnce=true;
            send({event:"ack",command:message.command});
            break;
        case "fifo-source":
            fifoSourceOnce=true;
            send({event:"ack",command:message.command});
            break;
        case "collide-temp":
            collideTempOnce = true;
            send({event:"ack",command:message.command});
            break;
        case "replace-artifact":
            replaceArtifactOnce = true;
            send({event: "ack", command: message.command});
            break;
        case "state":
            send({event: "state", starts: starts});
            break;
        case "stop":
            server.close(function () {
                process.exit();
            });
            break;
    }
});
