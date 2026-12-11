const fmt = (args: unknown[]) =>
  args.map((arg) => (arg instanceof Error ? arg.stack || arg.message : typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ');

export default {
  info: (...args: unknown[]) => console.log(fmt(args)),
  warn: (...args: unknown[]) => console.warn(fmt(args)),
  error: (...args: unknown[]) => console.error(fmt(args)),
  debug: (...args: unknown[]) => console.debug(fmt(args)),
};
