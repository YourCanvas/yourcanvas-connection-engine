#define _GNU_SOURCE
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <signal.h>
#include <stdio.h>
#include <dirent.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if !defined(ACCOUNT_FIRST) || !defined(FETCHER_UID)
#error "build with -DACCOUNT_FIRST=<uid> -DACCOUNT_LAST=<uid> -DFETCHER_UID=<uid> (vm/Dockerfile)"
#endif
#if FETCHER_UID >= ACCOUNT_FIRST && FETCHER_UID <= ACCOUNT_LAST
#error "the fetcher's user must not be an account user"
#endif

static const char *const PROGRAMS[] = { "/usr/bin/chromium", "/usr/bin/Xvnc", "/usr/local/bin/node", NULL };
static const char *const FETCHER_PROGRAM = "/usr/local/bin/node";
static const int RELAYED[] = { SIGTERM, SIGINT, SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2 };
static volatile pid_t child = 0;
#define TEXT_OF(x) #x
#define TEXT(x) TEXT_OF(x)
#define FETCHER_UID_TEXT TEXT(FETCHER_UID)

__attribute__((noreturn)) static void fail(const char *words) {
  fprintf(stderr, "yce-account: %s\n", words);
  exit(126);
}

static uid_t account_user(const char *text) {
  char *end;
  errno = 0;
  long uid = strtol(text, &end, 10);
  if (errno || end == text || *end || uid < ACCOUNT_FIRST || uid > ACCOUNT_LAST) fail("that is not an account user");
  return (uid_t)uid;
}

#if defined(__aarch64__)
#define NATIVE_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define NATIVE_ARCH AUDIT_ARCH_X86_64
#else
#error "an engine machine is ARM64 or x86-64"
#endif

/** The firewall sees only IP; through vsock the guest reaches its own control port. io_uring opens sockets past
 * this filter. Set while still root. */
static int no_vsock(void) {
  struct sock_filter code[] = {
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, NATIVE_ARCH, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef __x86_64__
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, __X32_SYSCALL_BIT, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 3, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_enter, 2, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_register, 1, 0),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 2, 1),
    // ENOSYS: programs then do without io_uring.
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 3),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_VSOCK, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EACCES),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = { .len = sizeof code / sizeof code[0], .filter = code };
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

#define TERM_SECONDS 5

static void relay(int sig) {
  if (child <= 0) return;
  kill(child, sig);
  if (sig == SIGTERM) alarm(TERM_SECONDS);
}

static void kill_program(int sig) {
  (void)sig;
  if (child > 0) kill(child, SIGKILL);
}

/** A browser's helper processes outlive it by a moment and write into its profile, which the engine may be emptying. */
#define LEFT_MS 5000

static void kill_children(void) {
  DIR *proc = opendir("/proc");
  if (!proc) return;
  pid_t self = getpid();
  struct dirent *e;
  while ((e = readdir(proc))) {
    char *end;
    long pid = strtol(e->d_name, &end, 10);
    if (end == e->d_name || *end) continue;
    char path[64], line[512];
    snprintf(path, sizeof path, "/proc/%ld/stat", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) continue;
    ssize_t n = read(fd, line, sizeof line - 1);
    close(fd);
    if (n <= 0) continue;
    line[n] = 0;
    // "pid (name) state ppid ...": the name may hold spaces and parentheses, so the fields after it count from the last ')'.
    char *after = strrchr(line, ')');
    char state;
    long ppid;
    if (after && sscanf(after + 1, " %c %ld", &state, &ppid) == 2 && ppid == self) kill((pid_t)pid, SIGKILL);
  }
  closedir(proc);
}

static void reap_left(void) {
  const struct timespec step = { 0, 20 * 1000 * 1000 };
  for (int waited = 0;;) {
    pid_t pid = waitpid(-1, NULL, WNOHANG);
    if (pid < 0 && errno == ECHILD) return;
    if (pid != 0) continue;
    if (waited >= LEFT_MS) break;
    nanosleep(&step, NULL);
    waited += 20;
  }
  for (;;) {
    kill_children();
    pid_t pid = waitpid(-1, NULL, 0);
    if (pid < 0 && errno == ECHILD) return;
  }
}

int main(int argc, char **argv) {
  struct passwd *engine = getpwnam("yce");
  if (!engine || getuid() != engine->pw_uid) fail("only the engine's user may use this");
  uid_t yce = engine->pw_uid;
  gid_t yce_group = engine->pw_gid;

  if (argc == 4 && strcmp(argv[1], "own") == 0) {
    uid_t uid = account_user(argv[3]);
    int fd = open(argv[2], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) != 0) fail("there is no such folder");
    if (st.st_uid != yce) fail("the folder is not the engine's");
    if (fchown(fd, uid, yce_group) != 0 || fchmod(fd, 02770) != 0) fail("could not give the folder away");
    close(fd);
    return 0;
  }

  if (argc >= 4 && strcmp(argv[1], "run") == 0) {
    uid_t uid;
    if (strcmp(argv[2], FETCHER_UID_TEXT) == 0) {
      uid = FETCHER_UID;
      if (strcmp(argv[3], FETCHER_PROGRAM) != 0) fail("the fetcher's user runs Node only");
    } else {
      uid = account_user(argv[2]);
      int known = 0;
      for (int i = 0; PROGRAMS[i]; i++) known |= strcmp(argv[3], PROGRAMS[i]) == 0;
      if (!known) fail("an account user does not run that program");
    }

    sigset_t all, before;
    sigfillset(&all);
    sigprocmask(SIG_BLOCK, &all, &before);
    pid_t parent = getpid();
    if (prctl(PR_SET_CHILD_SUBREAPER, 1) != 0) fail("could not keep the program's processes");
    pid_t pid = fork();
    if (pid < 0) fail("could not start the program");
    if (pid == 0) {
      if (no_vsock() != 0 || setgroups(0, NULL) != 0 || setresgid(uid, uid, uid) != 0 || setresuid(uid, uid, uid) != 0) _exit(126);
      umask(007);
      // After the change of user, which would clear it.
      if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != parent) _exit(126);
      sigprocmask(SIG_SETMASK, &before, NULL);
      execv(argv[3], argv + 3);
      _exit(127);
    }
    child = pid;
    if (setgroups(0, NULL) != 0 || setresgid(yce_group, yce_group, yce_group) != 0 || setresuid(yce, uid, uid) != 0) {
      kill(pid, SIGKILL);
      fail("could not give up root");
    }
    closefrom(3);
    struct sigaction pass = { .sa_handler = relay };
    sigemptyset(&pass.sa_mask);
    for (size_t i = 0; i < sizeof RELAYED / sizeof RELAYED[0]; i++) sigaction(RELAYED[i], &pass, NULL);
    struct sigaction late = { .sa_handler = kill_program };
    sigemptyset(&late.sa_mask);
    sigaction(SIGALRM, &late, NULL);
    sigprocmask(SIG_SETMASK, &before, NULL);
    int status;
    // Seen ended but not yet reaped, so a signal relayed meanwhile reaches no other process that took its number.
    siginfo_t ended;
    while (waitid(P_PID, pid, &ended, WEXITED | WNOWAIT) < 0) {
      if (errno != EINTR) fail("lost the program");
    }
    child = 0;
    while (waitpid(pid, &status, 0) < 0) {
      if (errno != EINTR) fail("lost the program");
    }
    reap_left();
    if (WIFSIGNALED(status)) {
      signal(WTERMSIG(status), SIG_DFL);
      raise(WTERMSIG(status));
      return 128 + WTERMSIG(status);
    }
    return WEXITSTATUS(status);
  }

  fail("use: yce-account own <folder> <account uid> | yce-account run <account or fetcher uid> <program> [argument...]");
}
