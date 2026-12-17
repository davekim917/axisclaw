// Preloaded by the conservation probe into the runner and the OpenCode server. Each wall-clock read adds the
// signed seconds stored in CLOCK_SHIM_FILE. The file stays mapped, so rewriting it in place moves the clock of
// processes that are already running. Raw syscalls avoid binding to a particular glibc symbol version.
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static const volatile int64_t *offset;

static int64_t shift(void) {
  if (!offset) {
    const char *path = getenv("CLOCK_SHIM_FILE");
    int fd = path ? open(path, O_RDONLY | O_CLOEXEC) : -1;
    void *map = fd < 0 ? MAP_FAILED : mmap(NULL, sizeof(int64_t), PROT_READ, MAP_SHARED, fd, 0);
    if (fd >= 0) close(fd);
    if (map == MAP_FAILED) abort();
    offset = map;
  }
  return *offset;
}

int clock_gettime(clockid_t id, struct timespec *ts) {
  int rc = syscall(SYS_clock_gettime, id, ts);
  if (rc == 0 && (id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE)) ts->tv_sec += shift();
  return rc;
}

int gettimeofday(struct timeval *tv, void *tz) {
  int rc = syscall(SYS_gettimeofday, tv, tz);
  if (rc == 0) tv->tv_sec += shift();
  return rc;
}

time_t time(time_t *out) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  if (out) *out = ts.tv_sec;
  return ts.tv_sec;
}
