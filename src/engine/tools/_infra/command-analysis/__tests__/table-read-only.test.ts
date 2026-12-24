import { describe, expect, it } from "bun:test";
import { isReadOnlyBashCommand } from "../read-only.ts";

// Commands proven through a table of their options: each accepted form runs
// unasked, every other form asks.

const ACCEPTED: Readonly<Record<string, readonly string[]>> = {
  fd: [
    "fd foo",
    "fd -e ts foo src",
    "fd -H -t f",
    "fd -tf -d2 x",
    "fd --type=file --max-depth 3 foo",
    "fd -L foo",
    "fd --search-path src foo",
    "fd --ignore-file .ignore foo",
    "fd --hyperlink=never foo",
    "fdfind -i foo",
  ],
  man: ["man ls", "man 1 ls", "man -k chmod", "man -f ls", "man -w ls", "man -S 1 -a ls"],
  help: ["help", "help cd", "help -d cd"],
  netstat: ["netstat -an", "netstat -rn", "netstat -i", "netstat -s", "netstat -f inet -n"],
  ps: ["ps", "ps aux", "ps auxww", "ps -ef", "ps -A", "ps -p 1", "ps -fp 1", "ps -u root"],
  base64: ["base64 a.txt", "base64 -i a.txt", "base64 -d x", "base64 -b 76 x", "base64 -w 0 x"],
  lsof: ["lsof", "lsof -i :8080", "lsof -nP -iTCP", "lsof -p 123", "lsof -t a.txt", "lsof -c node"],
  pgrep: ["pgrep node", "pgrep -l node", "pgrep -fl 'node x'", "pgrep -u root -x launchd"],
  tput: ["tput cols", "tput lines", "tput colors", "tput setaf 1", "tput -T xterm colors"],
  ss: ["ss -tlnp", "ss -s", "ss -a -f inet"],
  free: ["free", "free -h", "free -m -s 1 -c 2"],
  numfmt: ["numfmt --to=iec 1048576", "numfmt --from si 1K", "numfmt --header=1"],
  sleep: ["sleep 5", "sleep 0.5", "sleep 1m", "sleep infinity"],
  history: ["history", "history 20"],
  alias: ["alias"],
  ifconfig: ["ifconfig", "ifconfig en0"],
  ip: ["ip addr"],
  node: ["node -v", "node --version"],
  python: ["python --version", "python3 --version"],
  xargs: [
    "xargs",
    "xargs echo",
    "xargs -0 echo",
    "xargs -n 1 echo",
    "xargs -I {} echo x{}",
    "xargs -E EOF printf '%s\\n'",
    "xargs echo -n 5",
  ],
  docker: [
    "docker ps",
    "docker ps -aq",
    "docker ps -a --format '{{.Names}}'",
    "docker images",
    "docker images node",
    "docker logs web",
    "docker logs -f --tail 20 web",
    "docker inspect web",
    "docker inspect --format '{{.State.Status}}' web",
  ],
};

const REFUSED: Readonly<Record<string, readonly string[]>> = {
  fd: [
    "fd -x rm", // runs a program for each result
    "fd -X rm",
    "fd --exec rm {}",
    "fd --exec-batch rm",
    "fd -l foo", // runs ls
    "fd --list-details foo",
    "fd --base-directory /x foo", // moves where relative paths resolve
    "fd -u foo", // not in the table
    "fd --max-dep 2 foo", // an abbreviation
    "fd -H=x foo", // a flag given a value
  ],
  man: [
    "man ./x.1", // a page named by path is a file man reads
    "man ~/x.1",
    "man -P sh ls", // the pager is a program
    "man -M /x ls",
    "man -C /x/man.conf ls",
    "man -p t ls",
    "man -t ls",
    "man -l x.1",
  ],
  help: ["help ../x", "help -m cd"],
  netstat: ["netstat -an 1", "netstat -c", "netstat -p tcp", "netstat -w 1"],
  ps: [
    "ps auxe", // prints environments
    "ps eww",
    "ps -E",
    "ps -e -E",
    "ps -o pid,command", // not in the table
    "ps -C node",
    "ps -n x",
  ],
  base64: ["base64 -o out a.txt", "base64 --output=out a.txt", "base64 -b x a.txt"],
  lsof: [
    "lsof +m", // writes a mount supplement file
    "lsof +D /x",
    "lsof -D x", // builds a device cache file
    "lsof -i @host.example", // looks the host up on the network
    "lsof -i tcp@host.example:80",
    "lsof -A x",
    "lsof -k x",
    "lsof -p -D",
  ],
  pgrep: ["pgrep -I node", "pgrep -q node", "pgrep --sig x node"],
  tput: [
    "tput init", // runs the program the terminal description names
    "tput reset",
    "tput clear",
    "tput smcup",
    "tput -S",
    "tput -xS",
    "tput -T ../x cols",
    "tput setaf x",
  ],
  ss: ["ss -K", "ss -D out", "ss -F filter", "ss -N ns", "ss state established"],
  free: ["free x"],
  numfmt: ["numfmt --to-u=1 1", "numfmt -x 1"],
  sleep: ["sleep", "sleep x", "sleep -1"],
  history: ["history -c", "history -w x", "history 1 2"],
  alias: ["alias ll='ls -l'", "alias -p"],
  ifconfig: ["ifconfig en0 down", "ifconfig -a", "ifconfig 0"],
  ip: ["ip", "ip link", "ip addr add 1.2.3.4 dev eth0", "ip addr show"],
  node: ["node", "node -v --run x", "node -e 1", "node -vv", "node x.js"],
  python: ["python", "python -V", "python -c 1", "python3 x.py", "python --version x"],
  xargs: [
    "xargs head", // reads the files stdin names
    "xargs grep foo",
    "xargs tail",
    "xargs wc -l",
    "xargs rm",
    "xargs sh -c id",
    "xargs -E= EOF echo",
    "xargs -I x echo",
    "xargs -p echo",
    "xargs -o echo",
    "xargs -a list echo",
    "xargs -rI echo sh",
    "xargs -- rm",
  ],
  docker: [
    "docker",
    "docker -H tcp://x ps", // options before the subcommand
    "docker --context x ps",
    "docker run x",
    "docker exec web sh",
    "docker ps --format=~",
    "docker ps x",
    "docker logs",
    "docker logs a b",
    "docker inspect",
    "docker images a b",
  ],
};

describe("commands proven by their option table", () => {
  for (const [command, forms] of Object.entries(ACCEPTED)) {
    for (const form of forms) {
      it(`${command} allows: ${form}`, () => expect(isReadOnlyBashCommand(form)).toBe(true));
    }
  }
  for (const [command, forms] of Object.entries(REFUSED)) {
    for (const form of forms) {
      it(`${command} refuses: ${form}`, () => expect(isReadOnlyBashCommand(form)).toBe(false));
    }
  }
});
