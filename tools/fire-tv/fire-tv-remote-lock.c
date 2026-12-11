/* Build: arm-linux-gnueabihf-gcc -Os -static -s -Wall -Wextra -Werror
 *        fire-tv-remote-lock.c -o fire-tv-remote-lock-arm
 * The kernel releases an exclusive grab when its file descriptor closes. */
#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <linux/input.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/timerfd.h>
#include <unistd.h>

static int find_remote(void) {
    DIR *inputs = opendir("/dev/input");
    if (!inputs) { perror("opendir"); exit(1); }
    int remote = -1;
    struct dirent *entry;
    while ((entry = readdir(inputs))) {
        if (strncmp(entry->d_name, "event", 5) != 0) continue;
        int fd = openat(dirfd(inputs), entry->d_name, O_RDONLY | O_NONBLOCK);
        if (fd < 0) continue;
        char name[256] = {0};
        struct input_id id;
        if (ioctl(fd, EVIOCGNAME(sizeof(name)-1), name) >= 0 &&
            strcmp(name, "Amazon Fire TV Remote") == 0 &&
            ioctl(fd, EVIOCGID, &id) == 0 && id.vendor == 0x0171 && id.product == 0x0414) {
            if (ioctl(fd, EVIOCGRAB, 1) < 0) { perror("EVIOCGRAB"); exit(1); }
            remote = fd;
            break;
        }
        close(fd);
    }
    closedir(inputs);
    return remote;
}

int main(int argc, char **argv) {
    char *end;
    if (argc != 2) return 2;
    long seconds = strtol(argv[1], &end, 10);
    if (*end || seconds < 1 || seconds > 3600) return 2;
    int timer = timerfd_create(CLOCK_BOOTTIME, TFD_CLOEXEC);
    struct itimerspec duration = {.it_value.tv_sec = seconds};
    if (timer < 0 || timerfd_settime(timer, 0, &duration, NULL) < 0) { perror("timer"); return 1; }
    int watch = inotify_init1(IN_CLOEXEC);
    if (watch < 0 || inotify_add_watch(watch, "/dev/input", IN_CREATE | IN_ATTRIB | IN_DELETE) < 0) {
        perror("inotify"); return 1;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);
    int remote = -1, previous = -2;
    for (;;) {
        if (remote < 0) remote = find_remote();
        if (remote != previous) puts(remote < 0 ? "WAITING" : "LOCKED");
        previous = remote;
        struct pollfd events[] = {{STDIN_FILENO, POLLIN, 0}, {timer, POLLIN, 0},
                                  {watch, POLLIN, 0}, {remote, 0, 0}};
        if (poll(events, 4, -1) < 0) { perror("poll"); return 1; }
        if (events[0].revents || events[1].revents) break;
        if (events[3].revents) { close(remote); remote = -1; }
        if (events[2].revents) {
            char changes[4096];
            if (read(watch, changes, sizeof(changes)) <= 0) { perror("inotify read"); return 1; }
        }
    }
    if (remote >= 0) close(remote);
    puts("RELEASED");
    return 0;
}
