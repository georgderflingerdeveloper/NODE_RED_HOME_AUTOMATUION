/* Read usbmon completions. HomeControl keeps exclusive ownership of the InterfaceKit. */
#include <ctype.h>
#include <stdio.h>
#include <string.h>

static int input_state(const char *line, const char *endpoint)
{
    const char *fields = strstr(line, endpoint);
    if (!fields) return -1;
    fields += strlen(endpoint);
    if (strncmp(fields, "0:8 4 = ", 8) == 0) fields += 8;
    else if (strncmp(fields, "0 4 = ", 6) == 0) fields += 6;
    else return -1;
    if (strspn(fields, "0123456789abcdefABCDEF") != 8) return -1;
    /* Bit 3 is in the low nibble of the first byte. */
    return strchr("89abcdefABCDEF", fields[1]) != NULL;
}

int main(int argc, char **argv)
{
    if (argc != 3) return 2;
    char endpoint[64];
    if (snprintf(endpoint, sizeof(endpoint), " C %s ", argv[1]) >= (int)sizeof(endpoint)) return 2;
    FILE *stream = fopen(argv[2], "r");
    if (!stream) { perror("usbmon"); return 1; }

    char line[4096];
    int previous = -1;
    while (fgets(line, sizeof(line), stream)) {
        int state = input_state(line, endpoint);
        if (state < 0) continue;
        if (previous == 1 && state == 0) {
            if (puts("motion") == EOF || fflush(stdout) == EOF) break;
        }
        previous = state;
    }
    return ferror(stream) ? 1 : 0;
}
