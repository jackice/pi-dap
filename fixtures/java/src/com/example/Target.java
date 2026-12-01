package com.example;

public class Target {
    static int compute(int a, int b) {
        int total = a + b;
        return total;
    }

    public static void main(String[] args) throws Exception {
        System.out.println("READY " + ProcessHandle.current().pid());
        while (true) {
            int value = compute(2, 3);
            System.out.println("tick " + value);
            Thread.sleep(100);
        }
    }
}
