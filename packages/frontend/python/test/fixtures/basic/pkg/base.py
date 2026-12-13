class A:
    def run(self): pass

class B(A):
    def run(self): pass

class C(A):
    def run(self): pass

class D(B, C):
    def run(self): pass
