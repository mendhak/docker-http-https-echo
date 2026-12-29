const os = require('os');
const forge = require('node-forge');
const jwt = require('jsonwebtoken');
const http2express = require('http2-express');
const httpolyglot = require('@httptoolkit/httpolyglot');
const morgan = require('morgan');
const express = require('express')
const cookieParser = require('cookie-parser');
const concat = require('concat-stream');
const { promisify } = require('util');
const promBundle = require("express-prom-bundle");
const zlib = require("zlib");

const {
  PROMETHEUS_ENABLED = false,
  PROMETHEUS_METRICS_PATH = '/metrics',
  PROMETHEUS_WITH_PATH = false,
  PROMETHEUS_WITH_METHOD = 'true',
  PROMETHEUS_WITH_STATUS = 'true',
  PROMETHEUS_METRIC_TYPE = 'summary',
  MAX_HEADER_SIZE = 1048576,
  ADDITIONAL_TRUSTED_PROXIES,
  HTTPS_GENERATE_CERT_SANS
} = process.env

const maxHeaderSize = parseInt(MAX_HEADER_SIZE, 10) || 1048576;

const trustProxy = [
  'loopback',
  'linklocal',
  'uniquelocal',
  ...(ADDITIONAL_TRUSTED_PROXIES || '').split(',').map(proxy => proxy.trim()).filter(Boolean)
];

const sleep = promisify(setTimeout);
const metricsMiddleware = promBundle({
  metricsPath: PROMETHEUS_METRICS_PATH,
  includePath: (PROMETHEUS_WITH_PATH == 'true'),
  includeMethod: (PROMETHEUS_WITH_METHOD == 'true'),
  includeStatusCode: (PROMETHEUS_WITH_STATUS == 'true'),
  metricType: PROMETHEUS_METRIC_TYPE,
});

const app = http2express(express);
app.set('json spaces', 2);
app.set('trust proxy', trustProxy);

if(PROMETHEUS_ENABLED === 'true') {
  app.use(metricsMiddleware);
}

app.use(cookieParser(process.env.COOKIE_SECRET || 'examplekey'));

if(process.env.DISABLE_REQUEST_LOGS !== 'true'){
  app.use(morgan('combined'));
}

// Enforce MAX_HEADER_SIZE at the application level, 
// because it's not configurable for HTTP2 in Node :(
// https://github.com/nodejs/node/issues/35218
app.use(function(req, res, next){
  let totalHeaderSize = 0;
  for (const [name, value] of Object.entries(req.headers)) {
    totalHeaderSize += Buffer.byteLength(name);
    if (Array.isArray(value)) {
      for (const v of value) {
        totalHeaderSize += Buffer.byteLength(v);
      }
    } else {
      totalHeaderSize += Buffer.byteLength(value);
    }
  }
  if (totalHeaderSize > maxHeaderSize) {
    res.status(431).end();
    return;
  }
  next();
});

app.use(function(req, res, next){
  req.pipe(concat(function(data){

    if (req.get("Content-Encoding") === "gzip") {
      req.body = zlib.gunzipSync(data).toString('utf8');
    }
    else {
      req.body = data.toString('utf8');
    }
    next();
  }));
});
//Handle all paths. This /{*splat} is new Express 5 path syntax. https://expressjs.com/en/guide/migrating-5.html#path-syntax
app.all('/{*splat}', (req, res) => {
  
  if(process.env.OVERRIDE_RESPONSE_BODY_FILE_PATH){
    // Path is relative to current directory
    res.sendFile(process.env.OVERRIDE_RESPONSE_BODY_FILE_PATH, { root : __dirname});
    return;
  }

  const echo = {
    path: req.path,
    headers: req.headers,
    method: req.method,
    url: req.url,
    body: req.body,
    cookies: req.cookies,
    fresh: req.fresh,
    hostname: req.hostname,
    ip: req.ip,
    ips: req.ips,
    protocol: req.protocol,
    httpVersion: req.httpVersion,
    query: req.query,
    signedCookies: req.signedCookies,
    subdomains: req.subdomains,
    xhr: req.xhr,
    os: {
      hostname: os.hostname()
    },
    connection: {
      servername: req.socket.servername
    }
  };

  if(process.env.PRESERVE_HEADER_CASE){
    let newHeaders = {...req.headers};

    // req.headers is in lowercase, processed, deduplicated. req.rawHeaders is not.
    // Match on the preserved case of the header name, populate newHeaders with preserved case and processed value. 
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      let preservedHeaderName = req.rawHeaders[i];
      if (preservedHeaderName == preservedHeaderName.toLowerCase()) { continue; }
  
      newHeaders[preservedHeaderName] = req.header(preservedHeaderName);
      delete newHeaders[preservedHeaderName.toLowerCase()];
    }
    echo.headers = newHeaders;
  }
  

  //Add client certificate details to the output, if present
  //This only works if `requestCert` is true when starting the server.
  if(req.socket.getPeerCertificate){
    echo.clientCertificate = req.socket.getPeerCertificate();
  }

  //Include visible environment variables
  if(process.env.ECHO_INCLUDE_ENV_VARS){
    echo.env = process.env;
  }

  //If the Content-Type of the incoming body `is` JSON, it can be parsed and returned in the body
  if(req.is('application/json')){
    try {
      echo.json = JSON.parse(req.body)
    } catch (error) {
      console.warn("Invalid JSON Body received with Content-Type: application/json", error);
    }
  }

  //If there's a JWT header, parse it and decode and put it in the response
  if (process.env.JWT_HEADER) {
    let token = req.headers[process.env.JWT_HEADER.toLowerCase()];
    if (!token) {
      echo.jwt = token;
    } else {
      token = token.split(" ").pop();
      const decoded = jwt.decode(token, {complete: true});
      echo.jwt = decoded;
    }
  }

  //Set the status code to what the user wants
  const setResponseStatusCode = parseInt(req.headers["x-set-response-status-code"] || req.query["x-set-response-status-code"], 10)
  if (100 <= setResponseStatusCode && setResponseStatusCode < 600) {
    res.status(setResponseStatusCode)
  }

  //Delay the response for a user defined time
  const sleepTime = parseInt(req.headers["x-set-response-delay-ms"] || req.query["x-set-response-delay-ms"]) || 0;
  sleep(sleepTime).then(() => {

    //Set the response content type to what the user wants
    const setResponseContentType = req.headers["x-set-response-content-type"] || req.query["x-set-response-content-type"];

    if(setResponseContentType){
      res.contentType(setResponseContentType);
    }

    //Set the CORS policy
    if (process.env.CORS_ALLOW_ORIGIN){
      res.header('Access-Control-Allow-Origin', process.env.CORS_ALLOW_ORIGIN);
      if (process.env.CORS_ALLOW_METHODS) {
        res.header('Access-Control-Allow-Methods', process.env.CORS_ALLOW_METHODS);
      }
      if (process.env.CORS_ALLOW_HEADERS) {
        res.header('Access-Control-Allow-Headers', process.env.CORS_ALLOW_HEADERS);
      }
      if (process.env.CORS_ALLOW_CREDENTIALS) {
        res.header('Access-Control-Allow-Credentials', process.env.CORS_ALLOW_CREDENTIALS);
      }
    }

    //Ability to send an empty response back
    if (process.env.ECHO_BACK_TO_CLIENT != undefined && process.env.ECHO_BACK_TO_CLIENT == "false"){
      res.end();
    }
    //Ability to send just the request body in the response, nothing else
    else if ("response_body_only" in req.query && req.query["response_body_only"] == "true") {
      res.send(req.body);
    }
    //Normal behavior, send everything back
    else {
      res.json(echo);
    }

    //Certain paths can be ignored in the container logs, useful to reduce noise from healthchecks
    if (!process.env.LOG_IGNORE_PATH || !new RegExp(process.env.LOG_IGNORE_PATH).test(req.path)) {

      let spacer = 4;
      if(process.env.LOG_WITHOUT_NEWLINE){
        spacer = null;
      }

      console.log(JSON.stringify(echo, null, spacer));
    }
  });


});


// plain text http server, http2 server (aka "h2c")
var httpServer = httpolyglot.createServer({
  http: { maxHeaderSize: maxHeaderSize }, 
  http2: {}  // Enable HTTP/2 in polyglot library, but note, it doesn't support max header size. 
}, app).listen(process.env.HTTP_PORT || 8080);

//Generates an in-memory self-signed cert. Obviously, not meant for persistent use. 
function generateSelfSignedCertificate(sans) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = (Math.floor(Math.random() * 2 ** 32) + 1).toString(16);

  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(cert.validity.notBefore.getTime() + 365 * 24 * 60 * 60 * 1000);


  // Although CN is deprecated these days, keeping it for backward compatibility. I think we're not supposed to be adding IP addresses to CN so filtering it out here. 
  const isIPv4 = (value) => /^(\d{1,3}\.){3}\d{1,3}$/.test(value);
  const isIPv6 = (value) => value.includes(':');
  const dnsNames = sans.filter(s => !isIPv4(s) && !isIPv6(s)); 
  const commonName = dnsNames[0] || 'localhost';
  const certAttributes = [{ shortName: 'CN', value: commonName }, { shortName: 'O', value: 'http-https-echo' } ];

  cert.setSubject(certAttributes);
  cert.setIssuer(certAttributes);

  const altNames = [];
  for (const san of sans) {
    if (isIPv4(san) || isIPv6(san)) {
      altNames.push({ type: 7, ip: san }); // 2 = DNS, 7 = IP Address 
    } else {
      altNames.push({ type: 2, value: san });
    }
  }

  cert.setExtensions([
    { name: 'basicConstraints', cA: true },
    { name: 'subjectAltName', altNames }
  ]);

  cert.sign(keys.privateKey, forge.md.sha256.create());

  // let fingerprint;
  // try {
  //   const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  //   fingerprint = forge.md.sha256.create().update(der).digest().toHex().match(/../g).join(':');
  // } catch (error) {
  //   console.warn('Could not compute certificate fingerprint', error);
  // }
  // console.debug(`Generated a self-signed HTTPS certificate for CN '${commonName}' with SANs: ${sans.join(', ')}`);
  // console.debug(`Certificate SHA256 fingerprint: ${fingerprint}`);
  

  return {
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certPem: forge.pki.certificateToPem(cert),
  };
}

let tlsOpts;
if (HTTPS_GENERATE_CERT_SANS) {
  const certificateSANs = HTTPS_GENERATE_CERT_SANS.split(',').map(s => s.trim()).filter(Boolean);
  const generated = generateSelfSignedCertificate(certificateSANs);
  tlsOpts = {
    key: generated.keyPem,
    cert: generated.certPem,
    ALPNProtocols: [ 'h2', 'http/1.1'],
  };

} else {
  tlsOpts = {
    key: require('fs').readFileSync(process.env.HTTPS_KEY_FILE || 'testpk.pem'),
    cert: require('fs').readFileSync(process.env.HTTPS_CERT_FILE || 'fullchain.pem'),
    ALPNProtocols: [ 'h2', 'http/1.1'],
  };
}

//Whether to enable the client certificate feature
if(process.env.MTLS_ENABLE){
    tlsOpts = {
      requestCert: true,
      rejectUnauthorized: false,
      ...tlsOpts
    }
}

// https server, http2 server (aka "h2")
var httpsServer = httpolyglot.createServer({
  tls: tlsOpts,
  http: { maxHeaderSize: maxHeaderSize },
  http2: {} // Enable HTTP/2 in polyglot library, but note, it doesn't support max header size. 
}, app).listen(process.env.HTTPS_PORT || 8443);

console.log(`Listening on ports ${process.env.HTTP_PORT || 8080} for http, and ${process.env.HTTPS_PORT || 8443} for https.`);

let calledClose = false;

process.on('exit', function () {
  if (calledClose) return;
  console.log('Got exit event. Trying to stop Express server.');
  httpServer.close(function() {
    console.log("HTTP server closed");
  });
  httpsServer.close(function() {
    console.log("HTTPS server closed");
  });
});

process.on('SIGINT', shutDown);
process.on('SIGTERM', shutDown);

function shutDown(){
  console.log('Got a kill signal. Trying to exit gracefully.');
  calledClose = true;
  httpServer.close(function() {
    httpsServer.close(function() {
      console.log("HTTP and HTTPS servers closed. Asking process to exit.");
      process.exit()
    });
  });
}
