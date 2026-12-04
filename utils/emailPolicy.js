function isCspcEmail(email) {
  return typeof email === 'string' &&
    /^[^\s@]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*cspc\.edu\.ph$/i.test(email.trim());
}

module.exports = isCspcEmail;
