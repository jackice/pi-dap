package com.example;

public class App {
    static int compute(int a, int b) {
        int total = a + b;
        return total;
    }

    public static void main(String[] args) {
        int value = compute(2, 3);
        System.out.println("result=" + value);
    }
}
