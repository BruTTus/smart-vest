'use strict';

const { handler } = require('../server');

module.exports = (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.searchParams.get('__route');
  if (route) {
    const query = new URLSearchParams(url.searchParams);
    query.delete('__route');
    req.url = route + (query.size ? `?${query}` : '');
  }
  return handler(req, res);
};
