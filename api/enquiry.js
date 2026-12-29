"use strict";
const { createHandler } = require("./_lib/enquiry");

module.exports = createHandler({ env: process.env, fetchImpl: (...args) => fetch(...args) });
