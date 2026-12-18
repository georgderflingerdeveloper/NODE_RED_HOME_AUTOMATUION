#include <stdint.h>
#include <pthread.h>
#include <sched.h>

enum { LOWER, UPPER, CARDS };
static int requested[CARDS], reported[CARDS], rejected_output = -1;
static int delay_next, blocked_lower_writes, writes;
static int lower_order, record_lower;

void StartLowerOrder(void) { lower_order = 0; record_lower = 1; }
int FinishLowerOrder(void) { record_lower = 0; return lower_order; }

static pthread_mutex_t state_lock = PTHREAD_MUTEX_INITIALIZER;
static int measure, active[CARDS], peak[CARDS], active_total, peak_total;

void MeasureOverlap(void) { measure = 1; }
int Peak(int card) { return peak[card]; }
int PeakTotal(void) { return peak_total; }

static void enter(int card) {
    if (!measure) return;
    pthread_mutex_lock(&state_lock);
    if (++active[card] > peak[card]) peak[card] = active[card];
    if (++active_total > peak_total) peak_total = active_total;
    pthread_mutex_unlock(&state_lock);
    sched_yield();
    pthread_mutex_lock(&state_lock);
}
static void leave(int card) {
    if (!measure) return;
    active[card]--;
    active_total--;
    pthread_mutex_unlock(&state_lock);
}

void FlushReports(void) {
    for (int card = 0; card < CARDS; card++) reported[card] = requested[card];
}

void Reattach(int card) { requested[card] = reported[card] = 0; }
void DelayNextReport(int delay) { delay_next = delay; }
void RejectUpperOff(int pin) { rejected_output = pin; }
int Requested(int card) { return requested[card]; }
int UnsafeLowerWrites(void) { return blocked_lower_writes; }
int Writes(void) { return writes; }

int CPhidgetInterfaceKit_getOutputCount(void *handle, int *count) {
    int card = (int)(intptr_t)handle;
    enter(card);
    *count = 16;
    leave(card);
    return 0;
}

int CPhidgetInterfaceKit_getOutputState(void *handle, int pin, int *value) {
    int card = (int)(intptr_t)handle;
    if (card < LOWER || card >= CARDS || pin < 0 || pin >= 16) return 4;
    enter(card);
    *value = (reported[card] >> pin) & 1;
    leave(card);
    return 0;
}

int CPhidgetInterfaceKit_setOutputState(void *handle, int pin, int on) {
    int card = (int)(intptr_t)handle;
    if (card < LOWER || card >= CARDS || pin < 0 || pin >= 16) return 4;
    enter(card);
    writes++;
    // Count the pulses as well as their order, including a leading DO0.
    if (record_lower && card == LOWER && on) lower_order = lower_order * 16 + pin + 1;
    if (card == LOWER && pin >= 2 && pin <= 5 && on) blocked_lower_writes++;
    if (card == UPPER && pin == rejected_output && !on) { leave(card); return 0; }
    int bit = 1 << pin;
    requested[card] = on ? requested[card] | bit : requested[card] & ~bit;
    if (!delay_next) reported[card] = (reported[card] & ~bit) | (requested[card] & bit);
    delay_next = 0;
    leave(card);
    return 0;
}
