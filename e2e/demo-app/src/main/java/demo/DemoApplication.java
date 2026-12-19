package demo;

import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.actuate.web.exchanges.HttpExchangeRepository;
import org.springframework.boot.actuate.web.exchanges.InMemoryHttpExchangeRepository;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/**
 * A small application that can be made to misbehave on purpose: slow requests, failing requests
 * and a real deadlock between two threads. The end-to-end tests ask the MCP server to find them.
 */
@SpringBootApplication
public class DemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(DemoApplication.class, args);
    }

    /** Records recent requests for the httpexchanges endpoint. */
    @Bean
    HttpExchangeRepository httpExchangeRepository() {
        return new InMemoryHttpExchangeRepository();
    }

    @RestController
    static class DemoController {

        private static final Logger log = LoggerFactory.getLogger(DemoController.class);
        private final AtomicBoolean deadlockStarted = new AtomicBoolean();

        @GetMapping("/api/orders")
        List<Map<String, Object>> orders() {
            log.debug("listing orders");
            return List.of(Map.of("id", 1, "total", 42.5), Map.of("id", 2, "total", 17.0));
        }

        @GetMapping("/api/slow")
        Map<String, Object> slow(@RequestParam(defaultValue = "800") long ms) throws InterruptedException {
            Thread.sleep(Math.min(ms, 5_000));
            return Map.of("sleptMs", ms);
        }

        @GetMapping("/api/checkout")
        Map<String, Object> checkout() {
            throw new ResponseStatusException(HttpStatus.INTERNAL_SERVER_ERROR, "payment provider unavailable");
        }

        /** Starts two threads that take the same two locks in opposite order: a textbook deadlock. */
        @PostMapping("/demo/deadlock")
        @ResponseStatus(HttpStatus.ACCEPTED)
        Map<String, Object> deadlock() {
            if (deadlockStarted.compareAndSet(false, true)) {
                Object accountA = new Object();
                Object accountB = new Object();
                start("transfer-1", accountA, accountB);
                start("transfer-2", accountB, accountA);
            }
            return Map.of("started", true);
        }

        private static void start(String name, Object first, Object second) {
            Thread thread = new Thread(() -> {
                synchronized (first) {
                    sleepQuietly(200);
                    synchronized (second) {
                        log.info("never reached");
                    }
                }
            }, name);
            thread.setDaemon(true);
            thread.start();
        }

        private static void sleepQuietly(long ms) {
            try {
                Thread.sleep(ms);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }
}
