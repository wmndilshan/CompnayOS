/** Tasks as a person would write them, and the places in the code that someone
 *  who does them has to see. Every place was found by reading the code, not by
 *  asking the tool under test, and is named by its file and the first line of
 *  the definition. `dev` may be used to improve retrieval; `heldOut` may not. The first
 *  six were held out in earlier rounds or used from the start and have been looked at. */
export interface RetrievalTask {
  task: string;
  needs: [path: string, line: string][];
}

const express: RetrievalTask[] = [
  { task: "req.hostname is wrong when a client uses an IPv6 address in the Host header", needs: [["lib/request.js", "defineGetter(req, 'hostname', function hostname () {"], ["lib/request.js", "defineGetter(req, 'host', function host () {"]] },
  { task: "When trust proxy is a number, one proxy too many is trusted", needs: [["lib/utils.js", "exports.compileTrust = function compileTrust (val) {"]] },
  { task: "Clearing a cookie must ignore a maxAge the caller passes along", needs: [["lib/response.js", "res.clearCookie = function clearCookie (name, options) {"], ["lib/response.js", "res.cookie = function cookie (name, value, options) {"]] },
  { task: "Redirect pages must escape the URL they show as HTML", needs: [["lib/response.js", "res.redirect = function redirect (url) {"]] },
  { task: "Add a setting that makes JSON responses end with a newline", needs: [["lib/response.js", "res.json = function json (obj) {"], ["lib/response.js", "function stringify (value, replacer, spaces, escape) {"], ["lib/application.js", "app.defaultConfiguration = function defaultConfiguration () {"]] },
  { task: "A mounted sub-application does not inherit the settings of its parent", needs: [["lib/application.js", "app.defaultConfiguration = function defaultConfiguration () {"], ["lib/application.js", "app.use = function use (fn, ...rest) {"]] },
  { task: "The template file is not found when the views folder is given as a list", needs: [["lib/view.js", "View.prototype.lookup = function lookup (name) {"], ["lib/view.js", "function View (name, options) {"]] },
  { task: "Decide whether a conditional request can be answered with 304 not modified", needs: [["lib/request.js", "defineGetter(req, 'fresh', function fresh () {"], ["lib/response.js", "res.send = function send (body) {"]] },
  { task: "Subdomains are wrong when the host has more than one dot in its top-level domain", needs: [["lib/request.js", "defineGetter(req, 'subdomains', function subdomains () {"]] },
  { task: "A download shows the wrong file name when the caller also passes headers", needs: [["lib/response.js", "res.download = function download (path, filename, options, callback) {"]] },
];
const fastify: RetrievalTask[] = [
  { task: "A request whose body is larger than the limit is refused; the error should say how large the limit is", needs: [["lib/content-type-parser.js", "function rawBody (request, reply, options, parser, done) {"]] },
  { task: "Closing the server should not wait for idle keep-alive connections", needs: [["lib/server.js", "function createServer (options, httpHandler) {"]] },
  { task: "Trailers are sent before all of their async handlers have finished", needs: [["lib/reply.js", "function sendTrailer (payload, res, reply) {"]] },
  { task: "A stream that fails after the headers were sent must be logged and the connection destroyed", needs: [["lib/reply.js", "function sendStream (payload, res, reply) {"], ["lib/reply.js", "function logStreamError (err, reply, res) {"]] },
  { task: "Header schemas should match names whatever their case", needs: [["lib/validation.js", "function lowerCaseHeadersSchema ("]] },
  { task: "Registering a plugin that needs a decorator which does not exist gives an unclear message", needs: [["lib/plugin-utils.js", "function checkDecorators (fn) {"], ["lib/plugin-utils.js", "function _checkDecorators (that, instance, decorators, name) {"]] },
  { task: "Decorating requests with an object shares it between all requests and must be refused", needs: [["lib/decorate.js", "function checkReferenceType (name, fn) {"], ["lib/decorate.js", "function decorateRequest (name, fn, dependencies) {"]] },
  { task: "When an error handler itself throws, the next one up should get the error", needs: [["lib/error-handler.js", "function handleError (reply, error, cb) {"], ["lib/error-handler.js", "function fallbackErrorHandler (error, reply, cb) {"]] },
  { task: "Behind a proxy the client address is taken from the wrong end of the forwarded header", needs: [["lib/request.js", "function getTrustProxyFn (tp) {"], ["lib/request.js", "function buildRequestWithTrustProxy (R, trustProxy) {"]] },
  { task: "Listening on localhost should bind both the IPv4 and the IPv6 address", needs: [["lib/server.js", "function multipleBindings ("]] },
];
const flask: RetrievalTask[] = [
  { task: "The session cookie is written although nothing in the session changed", needs: [["src/flask/sessions.py", "    def should_set_cookie(self, app: Flask, session: SessionMixin) -> bool:"], ["src/flask/sessions.py", "class SecureCookieSession(CallbackDict[str, t.Any], SessionMixin):"]] },
  { task: "Allow old secret keys to still verify sessions after the key was changed", needs: [["src/flask/sessions.py", "    def get_signing_serializer(self, app: Flask) -> URLSafeTimedSerializer | None:"]] },
  { task: "Reading configuration from environment variables with a prefix does not handle nested keys", needs: [["src/flask/config.py", "    def from_prefixed_env("]] },
  { task: "The command line does not find the application when the factory function takes arguments", needs: [["src/flask/cli.py", "def find_app_by_string(module: ModuleType, app_name: str) -> Flask:"], ["src/flask/cli.py", "def _called_with_wrong_args(f: t.Callable[..., Flask]) -> bool:"]] },
  { task: "A view that returns a tuple with status and headers gives the wrong response", needs: [["src/flask/app.py", "    def make_response(self, rv: ft.ResponseReturnValue) -> Response:"]] },
  { task: "An exception raised in a before-request function should reach the registered error handler", needs: [["src/flask/app.py", "    def full_dispatch_request(self, ctx: AppContext) -> Response:"], ["src/flask/app.py", "    def handle_user_exception("], ["src/flask/app.py", "    def preprocess_request(self, ctx: AppContext) -> ft.ResponseReturnValue | None:"]] },
  { task: "Dates and decimals are not turned into JSON the way we want", needs: [["src/flask/json/provider.py", "def _default(o: t.Any) -> t.Any:"], ["src/flask/json/provider.py", "class DefaultJSONProvider(JSONProvider):"]] },
  { task: "A template of a blueprint should win over one of the application with the same name", needs: [["src/flask/templating.py", "class DispatchingJinjaLoader(BaseLoader):"], ["src/flask/templating.py", "    def _iter_loaders(self, template: str) -> t.Iterator[tuple[Scaffold, BaseLoader]]:"]] },
  { task: "The development server should accept a certificate and its key as options", needs: [["src/flask/cli.py", "class CertParamType(click.ParamType):  # type: ignore[type-arg]"], ["src/flask/cli.py", "def _validate_key(ctx: click.Context, param: click.Parameter, value: t.Any) -> t.Any:"]] },
  { task: "Variables from a .env file must not replace those that are already set", needs: [["src/flask/cli.py", "def load_dotenv("]] },
];
const got: RetrievalTask[] = [
  { task: "Do not send cookies and authorization to another host after a redirect", needs: [["source/core/options.ts", "export const crossOriginStripHeaders = ['host', 'cookie', 'cookie2', 'authorization', 'proxy-authorization'] as const;"], ["source/core/index.ts", "	private _stripCrossOriginState("]] },
  { task: "Respect the Retry-After header when deciding how long to wait before the next attempt", needs: [["source/core/calculate-retry-delay.ts", "const calculateRetryDelay"]] },
  { task: "Pagination fails for Link headers with commas inside the URL", needs: [["source/core/parse-link-header.ts", "const splitHeaderValue = (value: string, separator: string): string[] => {"], ["source/core/parse-link-header.ts", "export default function parseLinkHeader(link: string) {"]] },
  { task: "The response is shorter than its content-length and nobody notices", needs: [["source/core/index.ts", "	private _checkContentLengthMismatch("]] },
  { task: "Cached DNS results are used after they expired", needs: [["source/core/utils/dns-cache.ts", "	async #getCachedFamily(key: string, hostname: string)"]] },
  { task: "Requests to a unix socket should be possible with a URL", needs: [["source/core/utils/is-unix-socket-url.ts", "export function getUnixSocketPath(url: URL): string | undefined {"], ["source/core/options.ts", "export function normalizeUnixSocketUrl("]] },
  { task: "Upload progress never reaches one hundred percent", needs: [["source/core/index.ts", "	private _emitUploadComplete("], ["source/core/index.ts", "	private _emitProgress("]] },
  { task: "Aborting with a signal should reject the promise with an abort error", needs: [["source/core/index.ts", "	private _attachAbortListener("], ["source/core/errors.ts", "export class AbortError extends RequestError {"]] },
  { task: "A timeout for the TLS handshake is counted from the wrong moment", needs: [["source/core/timed-out.ts", "export default function timedOut("]] },
  { task: "Decompress brotli and zstd responses", needs: [["source/core/utils/decompress-response.ts", "export default function decompressResponseBody("]] },
];

const hono: RetrievalTask[] = [
  { task: "Deflate is chosen although the client gave it a quality of zero in Accept-Encoding", needs: [["src/middleware/compress/index.ts", "const selectEncoding = ("]] },
  { task: "A signed cookie whose signature was tampered with must come back as false", needs: [["src/utils/cookie.ts", "const verifySignature = async ("], ["src/utils/cookie.ts", "export const parseSigned = async ("]] },
  { task: "Cookies with the __Host- prefix need the secure flag and the root path", needs: [["src/utils/cookie.ts", "const _serialize = ("]] },
  { task: "The preflight answer must list the allowed methods and headers", needs: [["src/middleware/cors/index.ts", "export const cors = ("]] },
  { task: "Form fields with dots in their name should become nested objects, but not endlessly deep", needs: [["src/utils/body.ts", "const handleParsingNestedValues = ("], ["src/utils/body.ts", "const throwNestingLimitExceeded = ("]] },
  { task: "Calling next twice in one middleware must be an error", needs: [["src/compose.ts", "export const compose = <"]] },
  { task: "A percent sign that is not a valid escape in the path must not crash the request", needs: [["src/utils/url.ts", "export const tryDecode = ("], ["src/utils/url.ts", "export const getPath = ("]] },
  { task: "Weak and strong validators should be compared as equal when a client revalidates", needs: [["src/middleware/etag/index.ts", "function etagMatches("], ["src/middleware/etag/index.ts", "const stripWeak = ("]] },
  { task: "Redirect to the address without the slash at the end when nothing was found", needs: [["src/middleware/trailing-slash/index.ts", "export const trimTrailingSlash = ("]] },
  { task: "Uploads that are too large must be refused even without a Content-Length header", needs: [["src/middleware/body-limit/index.ts", "export const bodyLimit = ("]] },
];
const query: RetrievalTask[] = [
  { task: "Wait longer between attempts each time a request fails, up to half a minute", needs: [["packages/query-core/src/retryer.ts", "function defaultRetryDelay("], ["packages/query-core/src/retryer.ts", "export function createRetryer<"]] },
  { task: "Pause retries while the browser is offline and go on when it is back", needs: [["packages/query-core/src/retryer.ts", "export function canFetch("], ["packages/query-core/src/retryer.ts", "export function createRetryer<"]] },
  { task: "The order of the properties in a query key should not matter", needs: [["packages/query-core/src/utils.ts", "export function hashKey("]] },
  { task: "Keep the old object identity when refetched data did not change", needs: [["packages/query-core/src/utils.ts", "export function replaceEqualDeep<T>("], ["packages/query-core/src/utils.ts", "export function replaceData<"]] },
  { task: "Mutations with the same scope must run one after another", needs: [["packages/query-core/src/mutationCache.ts", "  canRun("], ["packages/query-core/src/mutationCache.ts", "  runNext("], ["packages/query-core/src/mutationCache.ts", "function scopeFor("]] },
  { task: "Failed queries should not be sent from the server to the client", needs: [["packages/query-core/src/hydration.ts", "export function defaultShouldDehydrateQuery("], ["packages/query-core/src/hydration.ts", "export function dehydrate("]] },
  { task: "Drop unused cache entries after the garbage collection time", needs: [["packages/query-core/src/removable.ts", "export abstract class Removable {"], ["packages/query-core/src/query.ts", "  #scheduleGcIfCached("]] },
  { task: "Refetch at an interval only while the window has focus, unless told otherwise", needs: [["packages/query-core/src/queryObserver.ts", "  #updateRefetchInterval("], ["packages/query-core/src/queryObserver.ts", "  #computeRefetchInterval("]] },
  { task: "Limit how many pages an infinite list keeps", needs: [["packages/query-core/src/infiniteQueryBehavior.ts", "export function infiniteQueryBehavior<"]] },
  { task: "Many cache updates at once should cause only one render", needs: [["packages/query-core/src/notifyManager.ts", "export function createNotifyManager("]] },
];

/* Forty questions that avoid the words of the code on purpose: the hard case. They were held
   out for the first measurement of the vectors and used for tuning afterwards. */
const zod: RetrievalTask[] = [
  { task: "When two object types are combined with and, and they disagree about a shared key, tell where they disagree", needs: [["packages/zod/src/v4/core/schemas.ts", "export function mergeValues("], ["packages/zod/src/v4/core/schemas.ts", "function handleIntersectionResults("]] },
  { task: "A message given on the field should beat one given for the call, which beats the translated default", needs: [["packages/zod/src/v4/core/util.ts", "export function finalizeIssue("]] },
  { task: "0.3 is refused as a multiple of 0.1", needs: [["packages/zod/src/v4/core/util.ts", "export function floatSafeRemainder("]] },
  { task: "Refuse a login token whose header names another signing method than expected", needs: [["packages/zod/src/v4/core/schemas.ts", "export function isValidJWT("]] },
  { task: "Text with emoji is measured as longer than it looks", needs: [["packages/zod/src/v4/core/util.ts", "export function codePointLength("]] },
  { task: "Print everything that was wrong with the input as readable lines for a terminal", needs: [["packages/zod/src/v4/core/errors.ts", "export function prettifyError("], ["packages/zod/src/v4/core/errors.ts", "export function toDotPath("]] },
  { task: "No alternative accepts the input: decide which complaints the user gets to see", needs: [["packages/zod/src/v4/core/schemas.ts", "function handleUnionResults("]] },
  { task: "The page forbids generating code from strings; the slow path has to be taken there", needs: [["packages/zod/src/v4/core/util.ts", "export const allowsEval"], ["packages/zod/src/v4/core/schemas.ts", "export const $ZodObjectJIT"]] },
];
const trpc: RetrievalTask[] = [
  { task: "After the connection drops, continue the stream after the last event that arrived", needs: [["packages/server/src/unstable-core-do-not-import/http/contentType.ts", "export function getLastEventId("], ["packages/client/src/internals/inputWithTrackedEventId.ts", "export function inputWithTrackedEventId("]] },
  { task: "Several calls sent together can make the address longer than servers accept", needs: [["packages/client/src/links/httpBatchLink.ts", "export function httpBatchLink"], ["packages/client/src/internals/dataLoader.ts", "export function dataLoader<"]] },
  { task: "Do not show clients where in our code something crashed when running in production", needs: [["packages/server/src/unstable-core-do-not-import/error/formatter.ts", "export function getDefaultErrorShape("], ["packages/server/src/unstable-core-do-not-import/rootConfig.ts", "export function isDevDefault("]] },
  { task: "Names with brackets in an uploaded form should become lists and nested objects", needs: [["packages/server/src/unstable-core-do-not-import/http/formDataToObject.ts", "export function formDataToObject("], ["packages/server/src/unstable-core-do-not-import/http/formDataToObject.ts", "function set("]] },
  { task: "Changing data with a plain link must be refused", needs: [["packages/server/src/unstable-core-do-not-import/http/resolveResponse.ts", "const TYPE_ACCEPTED_METHOD_MAP:"]] },
  { task: "Load a part of the API only when it is called for the first time", needs: [["packages/server/src/unstable-core-do-not-import/router.ts", "export function lazy<"], ["packages/server/src/unstable-core-do-not-import/router.ts", "export async function getProcedureAtPath("]] },
  { task: "Which status does the answer get when some of the grouped calls worked and others did not", needs: [["packages/server/src/unstable-core-do-not-import/http/getHTTPStatusCode.ts", "export function getHTTPStatusCode("]] },
  { task: "Wait longer before every new attempt to open the socket", needs: [["packages/client/src/links/wsLink/wsClient/options.ts", "export const exponentialBackoff"]] },
];
const tanstack_router: RetrievalTask[] = [
  { task: "Links that would run a script must not be followed", needs: [["packages/router-core/src/utils.ts", "export function isDangerousProtocol("], ["packages/router-core/src/utils.ts", "export function getUrlScheme("]] },
  { task: "Two patterns with a placeholder fit the address; the more specific one should win", needs: [["packages/router-core/src/new-process-route-tree.ts", "function sortDynamic<"], ["packages/router-core/src/new-process-route-tree.ts", "function findMatch<"]] },
  { task: "Going back should show the page at the height where the reader left it", needs: [["packages/router-core/src/scroll-restoration.ts", "export function setupScrollRestoration("]] },
  { task: "Keep some of the query string when the user follows a link", needs: [["packages/router-core/src/searchMiddleware.ts", "export function retainSearchParams<"]] },
  { task: "Numbers and objects in the query string should come back as what they were, not as text", needs: [["packages/router-core/src/searchParams.ts", "export function parseSearchWith("], ["packages/router-core/src/searchParams.ts", "export function stringifySearchWith("]] },
  { task: "The application lives in a folder of the site, not at its top", needs: [["packages/router-core/src/rewrite.ts", "export function rewriteBasepath("]] },
  { task: "After a new release, pages that were open fail to fetch their old chunks", needs: [["packages/router-core/src/utils.ts", "export function isModuleNotFoundError("], ["packages/react-router/src/lazyRouteComponent.tsx", "export function lazyRouteComponent<"]] },
  { task: "A link to the parent page written with two dots goes to the wrong place", needs: [["packages/router-core/src/path.ts", "export function resolvePath("]] },
];
const click: RetrievalTask[] = [
  { task: "Did you mean: propose similar flags after a typing mistake", needs: [["src/click/exceptions.py", "class NoSuchOption(UsageError):"]] },
  { task: "Long output should be shown one screen at a time", needs: [["src/click/_termui_impl.py", "def _pipepager("], ["src/click/_termui_impl.py", "def _pager_contextmanager("]] },
  { task: "The remaining time shown while work is going on jumps around", needs: [["src/click/_termui_impl.py", "    def eta(self)"], ["src/click/_termui_impl.py", "    def time_per_iteration(self)"]] },
  { task: "A half-written output file must never replace the old one", needs: [["src/click/_compat.py", "class _AtomicFile:"], ["src/click/_compat.py", "def open_stream("]] },
  { task: "Take the value from the environment when it was not typed", needs: [["src/click/core.py", "    def resolve_envvar_value(self, ctx: Context)"], ["src/click/core.py", "    def value_from_envvar(self, ctx: Context)"]] },
  { task: "Break long descriptions into lines but leave some paragraphs as they were typed", needs: [["src/click/formatting.py", "def wrap_text("]] },
  { task: "Try a program in a test with fake keyboard input and catch what it prints", needs: [["src/click/testing.py", "class CliRunner:"], ["src/click/testing.py", "    def isolation("], ["src/click/testing.py", "def make_input_stream("]] },
  { task: "Leave out colours when the output goes into a file", needs: [["src/click/_compat.py", "def should_strip_ansi("], ["src/click/_compat.py", "def strip_ansi("]] },
];
const cobra: RetrievalTask[] = [
  { task: "A mistyped subcommand should get a hint with the closest names", needs: [["command.go", "func (c *Command) SuggestionsFor("], ["command.go", "func (c *Command) findSuggestions("], ["cobra.go", "func ld("]] },
  { task: "User name and password only make sense together: refuse one without the other", needs: [["flag_groups.go", "func validateRequiredFlagGroups("], ["flag_groups.go", "func (c *Command) MarkFlagsRequiredTogether("]] },
  { task: "Setup code of every ancestor should run before the command itself, outermost first", needs: [["command.go", "func (c *Command) execute("]] },
  { task: "A switch defined at the top should also work in everything below it", needs: [["command.go", "func (c *Command) updateParentsPflags("], ["command.go", "func (c *Command) mergePersistentFlags("]] },
  { task: "Somebody double-clicks the program in the file manager and the window closes at once", needs: [["command_win.go", "func preExecHook("]] },
  { task: "Write reference pages for the man command", needs: [["doc/man_docs.go", "func genMan("], ["doc/man_docs.go", "func GenManTreeFromOpts("]] },
  { task: "-v already means verbose, so printing the release number needs the long form only", needs: [["command.go", "func (c *Command) InitDefaultVersionFlag("]] },
  { task: "Pressing tab should not offer a switch that contradicts one already typed", needs: [["flag_groups.go", "func (c *Command) enforceFlagGroupsForCompletion("]] },
];

/* Written after the last change to the ranking. */
const uvicorn: RetrievalTask[] = [
  { task: "On shutdown, requests that are still running are cut off instead of being given time to finish", needs: [["uvicorn/server.py", "    async def shutdown("], ["uvicorn/server.py", "    async def _wait_tasks_to_complete("]] },
  { task: "Replace a worker that died or hangs with a new one", needs: [["uvicorn/supervisors/multiprocess.py", "    def keep_subprocess_alive("], ["uvicorn/supervisors/multiprocess.py", "    def is_alive("]] },
  { task: "The client address is wrong behind a load balancer that uses an IPv6 range", needs: [["uvicorn/middleware/proxy_headers.py", "class _TrustedHosts:"], ["uvicorn/middleware/proxy_headers.py", "def _parse_host_port("]] },
  { task: "The server should not start when the application fails while starting up", needs: [["uvicorn/lifespan/on.py", "    async def startup("], ["uvicorn/lifespan/on.py", "    async def send("]] },
  { task: "Explain better what is wrong when the module:attribute argument cannot be loaded", needs: [["uvicorn/importer.py", "def import_from_string("]] },
  { task: "A slow client makes the memory grow while a big response is sent", needs: [["uvicorn/protocols/http/flow_control.py", "    def pause_writing("], ["uvicorn/protocols/http/flow_control.py", "    async def drain("]] },
  { task: "Restart when a file changes, but not for files in an excluded folder", needs: [["uvicorn/supervisors/watchfilesreload.py", "    def __call__("], ["uvicorn/supervisors/basereload.py", "    def restart("]] },
  { task: "Status codes in the access log should have a colour for each class", needs: [["uvicorn/logging.py", "    def get_status_code("]] },
];
const just: RetrievalTask[] = [
  { task: "Two recipes that depend on each other must be reported, not loop forever", needs: [["src/recipe_resolver.rs", "  fn resolve_recipe("], ["src/recipe_resolver.rs", "  fn resolve_dependency("]] },
  { task: "Look for the justfile in the folders above when there is none here", needs: [["src/search.rs", "  fn justfile("], ["src/search.rs", "  fn project_root("]] },
  { task: "Load variables from a .env file unless they are already set in the environment", needs: [["src/dotenv.rs", "pub(crate) fn load("], ["src/dotenv.rs", "fn load_from_file("]] },
  { task: "Pressing ctrl-c should wait for the running command before the program ends", needs: [["src/signal_handler.rs", "  fn handle("], ["src/signal_handler.rs", "  pub(crate) fn spawn<T>("]] },
  { task: "Ask the user before a dangerous recipe is run", needs: [["src/recipe.rs", "  pub(crate) fn confirm("]] },
  { task: "Skip a recipe when its input files did not change since the last run", needs: [["src/cache.rs", "  pub(crate) fn status("], ["src/recipe.rs", "  fn cache_status("]] },
  { task: "Pick a recipe interactively with fzf", needs: [["src/subcommand.rs", "  fn choose("]] },
  { task: "Strip the common leading whitespace of a multi-line string", needs: [["src/unindent.rs", "pub fn unindent("]] },
];
const commander: RetrievalTask[] = [
  { task: "Two options that exclude each other are given together, one of them through an environment variable", needs: [["lib/command.js", "  _checkForConflictingLocalOptions("], ["lib/command.js", "  _conflictingOption("], ["lib/command.js", "  _parseOptionsEnv("]] },
  { task: "Long descriptions in the help should wrap to the width of the terminal and keep their indent", needs: [["lib/help.js", "  boxWrap("], ["lib/help.js", "  formatItem("]] },
  { task: "Suggest the closest command when the user misspells it", needs: [["lib/suggestSimilar.js", "export function suggestSimilar("], ["lib/command.js", "  unknownCommand("]] },
  { task: "A subcommand in its own file is not found when the program was installed through a link", needs: [["lib/command.js", "  _executeSubCommand("], ["lib/command.js", "  _checkForMissingExecutable("]] },
  { task: "Parsing twice with the same program keeps the option values of the first time", needs: [["lib/command.js", "  saveStateBeforeParse("], ["lib/command.js", "  restoreStateBeforeParse("]] },
  { task: "Short flags written together like -abc, where the last one takes a value", needs: [["lib/command.js", "  parseOptions("]] },
  { task: "Run asynchronous code before and after every action", needs: [["lib/command.js", "  hook("], ["lib/command.js", "  _chainOrCallHooks("]] },
  { task: "An option that turns on another option unless the user chose a value", needs: [["lib/command.js", "  _parseOptionsImplied("], ["lib/option.js", "  implies("]] },
];

export const RETRIEVAL: { set: "dev" | "hard" | "heldOut"; repository: string; tasks: RetrievalTask[] }[] = [
  { set: "dev", repository: "express", tasks: express },
  { set: "dev", repository: "fastify", tasks: fastify },
  { set: "dev", repository: "flask", tasks: flask },
  { set: "dev", repository: "got", tasks: got },
  { set: "dev", repository: "hono", tasks: hono },
  { set: "dev", repository: "tanstack-query", tasks: query },
  { set: "hard", repository: "zod", tasks: zod },
  { set: "hard", repository: "trpc", tasks: trpc },
  { set: "hard", repository: "tanstack-router", tasks: tanstack_router },
  { set: "hard", repository: "click", tasks: click },
  { set: "hard", repository: "cobra", tasks: cobra },
  { set: "heldOut", repository: "uvicorn", tasks: uvicorn },
  { set: "heldOut", repository: "just", tasks: just },
  { set: "heldOut", repository: "commander", tasks: commander },
];
